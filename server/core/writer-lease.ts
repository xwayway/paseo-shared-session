export type WriterLeasePhase = "held" | "releasing";

export interface WriterLeaseSnapshot {
  key: string;
  ownerId: string | null;
  subscriberIds: string[];
  phase: WriterLeasePhase;
  revision: number;
}

interface WriterLeaseRecord {
  key: string;
  ownerId: string | null;
  subscribers: Set<string>;
  phase: WriterLeasePhase;
  releaseToken: number | null;
  revision: number;
}

export interface AttachWriterLeaseResult {
  lease: WriterLeaseSnapshot;
  acquired: boolean;
  added: boolean;
}

export interface DetachWriterLeaseResult {
  lease: WriterLeaseSnapshot;
  empty: boolean;
  ownerChanged: boolean;
}

export class WriterLeaseError extends Error {}

function requiredId(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new WriterLeaseError(`${label} must not be empty`);
  return normalized;
}

export class WriterLeaseManager {
  private readonly leases = new Map<string, WriterLeaseRecord>();
  private nextReleaseToken = 1;

  attach(key: string, clientId: string): AttachWriterLeaseResult {
    const normalizedClient = requiredId(clientId, "Client ID");
    const existing = this.leases.get(key);
    if (existing) {
      if (existing.phase === "releasing") {
        throw new WriterLeaseError(`Session ${key} is releasing its writer`);
      }
      if (existing.subscribers.has(normalizedClient)) {
        return {
          lease: this.snapshotLease(existing),
          acquired: false,
          added: false,
        };
      }
      if (!existing.ownerId) existing.ownerId = normalizedClient;
      existing.subscribers.add(normalizedClient);
      existing.revision += 1;
      return {
          lease: this.snapshotLease(existing),
        acquired: false,
        added: true,
      };
    }

    const lease: WriterLeaseRecord = {
      key,
      ownerId: normalizedClient,
      subscribers: new Set([normalizedClient]),
      phase: "held",
      releaseToken: null,
      revision: 1,
    };
    this.leases.set(key, lease);
    return {
      lease: this.snapshotLease(lease),
      acquired: true,
      added: true,
    };
  }

  detach(key: string, clientId: string): DetachWriterLeaseResult | null {
    const lease = this.leases.get(key);
    if (!lease || !lease.subscribers.delete(clientId)) return null;
    const ownerChanged = lease.ownerId === clientId && lease.subscribers.size > 0;
    if (ownerChanged) lease.ownerId = lease.subscribers.values().next().value ?? null;
    if (lease.subscribers.size === 0) lease.ownerId = null;
    lease.revision += 1;
    return {
      lease: this.snapshotLease(lease),
      empty: lease.subscribers.size === 0,
      ownerChanged,
    };
  }

  beginRelease(key: string): number | null {
    const lease = this.leases.get(key);
    if (!lease || lease.phase === "releasing") return null;
    if (lease.subscribers.size > 0) {
      throw new WriterLeaseError(`Session ${key} still has active subscribers`);
    }
    lease.phase = "releasing";
    lease.releaseToken = this.nextReleaseToken++;
    lease.revision += 1;
    return lease.releaseToken;
  }

  completeRelease(key: string, token: number, released: boolean): boolean {
    const lease = this.leases.get(key);
    if (
      !lease ||
      lease.phase !== "releasing" ||
      lease.releaseToken !== token
    ) {
      return false;
    }
    if (released) {
      this.leases.delete(key);
      return true;
    }
    lease.phase = "held";
    lease.releaseToken = null;
    lease.ownerId = null;
    lease.revision += 1;
    return false;
  }

  get(key: string): WriterLeaseSnapshot | null {
    const lease = this.leases.get(key);
    return lease ? this.snapshotLease(lease) : null;
  }

  isReleasing(key: string): boolean {
    return this.leases.get(key)?.phase === "releasing";
  }

  participants(key: string): string[] {
    return [...(this.leases.get(key)?.subscribers ?? [])];
  }

  discard(key: string): void {
    this.leases.delete(key);
  }

  snapshot(): WriterLeaseSnapshot[] {
    return [...this.leases.values()].map((lease) => this.snapshotLease(lease));
  }

  clear(): void {
    this.leases.clear();
  }

  private snapshotLease(lease: WriterLeaseRecord): WriterLeaseSnapshot {
    return {
      key: lease.key,
      ownerId: lease.ownerId,
      subscriberIds: [...lease.subscribers],
      phase: lease.phase,
      revision: lease.revision,
    };
  }
}
