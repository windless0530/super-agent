export type InboundMessageHandler<TEvent> = (event: TEvent) => Promise<void>;

export class MessageRouter<TEvent extends { kind: string }> {
  private readonly handlers = new Map<string, InboundMessageHandler<TEvent>[]>();

  on(kind: string, handler: InboundMessageHandler<TEvent>): void {
    const list = this.handlers.get(kind) ?? [];
    list.push(handler);
    this.handlers.set(kind, list);
  }

  async dispatch(event: TEvent): Promise<void> {
    const specific = this.handlers.get(event.kind) ?? [];
    const wildcard = this.handlers.get("*") ?? [];
    for (const handler of [...specific, ...wildcard]) {
      await handler(event);
    }
  }
}
