export class MessageBudget {
  check(message: unknown, now?: number): string | undefined;
}
export class WorkerHeartbeat {
  constructor(ping: (nonce: string) => void, expired: () => void);
  acknowledge(data: unknown): boolean;
  close(): void;
}
