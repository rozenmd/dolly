
export class SessionStartKey {
  private current?: { of: string; key: string };

  private readonly mint: () => string;

  constructor(mint: () => string = () => crypto.randomUUID()) {
    this.mint = mint;
  }

  for(composed: string): string {
    if (this.current?.of !== composed) this.current = { of: composed, key: this.mint() };

    return this.current.key;
  }

  succeeded() {
    this.current = undefined;
  }
}
