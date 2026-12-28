export interface SessionIdentity {
  provider: string;
  nativeId: string;
  scope?: string;
}

export interface SessionRecord<Metadata> extends SessionIdentity {
  key: string;
  metadata: Metadata;
  createdAt: number;
  updatedAt: number;
}

export class SessionRegistryError extends Error {}

function requiredIdentifier(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new SessionRegistryError(`${label} must not be empty`);
  return normalized;
}

export function normalizeSessionIdentity(identity: SessionIdentity): SessionIdentity {
  return {
    provider: requiredIdentifier(identity.provider, "Session provider"),
    nativeId: requiredIdentifier(identity.nativeId, "Native session ID"),
    ...(identity.scope?.trim() ? { scope: identity.scope.trim() } : {}),
  };
}

export function sessionKey(identity: SessionIdentity): string {
  const normalized = normalizeSessionIdentity(identity);
  return JSON.stringify([normalized.provider, normalized.scope ?? "", normalized.nativeId]);
}

export class SessionRegistry<Metadata> {
  private readonly sessions = new Map<string, SessionRecord<Metadata>>();

  constructor(private readonly now: () => number = Date.now) {}

  upsert(identity: SessionIdentity, metadata: Metadata): SessionRecord<Metadata> {
    const normalized = normalizeSessionIdentity(identity);
    const key = sessionKey(normalized);
    const timestamp = this.now();
    const existing = this.sessions.get(key);
    if (existing) {
      existing.metadata = metadata;
      existing.updatedAt = timestamp;
      return existing;
    }
    const record: SessionRecord<Metadata> = {
      ...normalized,
      key,
      metadata,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.sessions.set(key, record);
    return record;
  }

  get(identity: SessionIdentity): SessionRecord<Metadata> | null {
    return this.sessions.get(sessionKey(identity)) ?? null;
  }

  getByKey(key: string): SessionRecord<Metadata> | null {
    return this.sessions.get(key) ?? null;
  }

  setMetadata(identity: SessionIdentity, metadata: Metadata): SessionRecord<Metadata> | null {
    const record = this.get(identity);
    if (!record) return null;
    record.metadata = metadata;
    record.updatedAt = this.now();
    return record;
  }

  delete(identity: SessionIdentity): SessionRecord<Metadata> | null {
    const key = sessionKey(identity);
    const record = this.sessions.get(key) ?? null;
    if (record) this.sessions.delete(key);
    return record;
  }

  clear(): void {
    this.sessions.clear();
  }

  get size(): number {
    return this.sessions.size;
  }

  values(): SessionRecord<Metadata>[] {
    return [...this.sessions.values()];
  }
}
