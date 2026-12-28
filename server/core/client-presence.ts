export interface ClientDescriptor {
  providerId?: string;
  adapterId?: string;
  name?: string;
  title?: string;
  version?: string;
}

export interface ClientPresenceSnapshot extends ClientDescriptor {
  clientId: string;
  initialized: boolean;
  sessionKeys: string[];
  connectedAt: number;
  initializedAt: number | null;
}

interface ClientPresenceRecord extends ClientDescriptor {
  clientId: string;
  initialized: boolean;
  sessionKeys: Set<string>;
  connectedAt: number;
  initializedAt: number | null;
}

export class ClientPresenceError extends Error {}

function normalizeDescriptor(descriptor: ClientDescriptor): ClientDescriptor {
  const normalized: ClientDescriptor = {};
  if (descriptor.providerId?.trim()) normalized.providerId = descriptor.providerId.trim();
  if (descriptor.adapterId?.trim()) normalized.adapterId = descriptor.adapterId.trim();
  if (descriptor.name?.trim()) normalized.name = descriptor.name.trim();
  if (descriptor.title?.trim()) normalized.title = descriptor.title.trim();
  if (descriptor.version?.trim()) normalized.version = descriptor.version.trim();
  return normalized;
}

export class ClientPresence {
  private readonly clients = new Map<string, ClientPresenceRecord>();

  constructor(private readonly now: () => number = Date.now) {}

  register(
    clientId: string,
    descriptor: ClientDescriptor = {},
  ): ClientPresenceSnapshot {
    const normalizedId = clientId.trim();
    if (!normalizedId) throw new ClientPresenceError("Client ID must not be empty");
    if (this.clients.has(normalizedId)) {
      throw new ClientPresenceError(`Client ${normalizedId} is already registered`);
    }
    const record: ClientPresenceRecord = {
      clientId: normalizedId,
      ...normalizeDescriptor(descriptor),
      initialized: false,
      sessionKeys: new Set<string>(),
      connectedAt: this.now(),
      initializedAt: null,
    };
    this.clients.set(normalizedId, record);
    return this.snapshotRecord(record);
  }

  updateDescriptor(clientId: string, descriptor: ClientDescriptor): boolean {
    const record = this.clients.get(clientId);
    if (!record) return false;
    Object.assign(record, normalizeDescriptor(descriptor));
    return true;
  }

  markInitialized(clientId: string): boolean {
    const record = this.clients.get(clientId);
    if (!record) return false;
    if (!record.initialized) {
      record.initialized = true;
      record.initializedAt = this.now();
    }
    return true;
  }

  isInitialized(clientId: string): boolean {
    return this.clients.get(clientId)?.initialized === true;
  }

  has(clientId: string): boolean {
    return this.clients.has(clientId);
  }

  attachSession(clientId: string, key: string): boolean {
    const record = this.clients.get(clientId);
    if (!record) return false;
    record.sessionKeys.add(key);
    return true;
  }

  detachSession(clientId: string, key: string): boolean {
    return this.clients.get(clientId)?.sessionKeys.delete(key) ?? false;
  }

  remove(clientId: string): ClientPresenceSnapshot | null {
    const record = this.clients.get(clientId);
    if (!record) return null;
    const snapshot = this.snapshotRecord(record);
    this.clients.delete(clientId);
    return snapshot;
  }

  get(clientId: string): ClientPresenceSnapshot | null {
    const record = this.clients.get(clientId);
    return record ? this.snapshotRecord(record) : null;
  }

  sessionClients(key: string): string[] {
    return [...this.clients.values()]
      .filter((record) => record.sessionKeys.has(key))
      .map((record) => record.clientId);
  }

  snapshot(): ClientPresenceSnapshot[] {
    return [...this.clients.values()].map((record) => this.snapshotRecord(record));
  }

  get size(): number {
    return this.clients.size;
  }

  get initializedCount(): number {
    return [...this.clients.values()].filter((record) => record.initialized).length;
  }

  clear(): void {
    this.clients.clear();
  }

  private snapshotRecord(record: ClientPresenceRecord): ClientPresenceSnapshot {
    return {
      clientId: record.clientId,
      ...(record.adapterId ? { adapterId: record.adapterId } : {}),
      ...(record.name ? { name: record.name } : {}),
      ...(record.title ? { title: record.title } : {}),
      ...(record.version ? { version: record.version } : {}),
      initialized: record.initialized,
      sessionKeys: [...record.sessionKeys],
      connectedAt: record.connectedAt,
      initializedAt: record.initializedAt,
    };
  }
}
