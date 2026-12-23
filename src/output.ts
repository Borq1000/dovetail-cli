// Process only complete lines. A transport may split a bearer token anywhere.
export class Transcript {
  private text = "";
  private sent = 0;
  constructor(
    private clean: (text: string) => string,
    private print: (text: string) => void,
  ) {}
  push(delta: string, live = true) {
    this.text += delta;
    // Keep the entire stream for redaction across mode changes. Hidden
    // lines must never advance the visible cursor.
    if (!live) return;
    const end = this.text.lastIndexOf("\n") + 1;
    if (!end || this.text.includes("-----BEGIN")) return;
    // Only release a complete prefix, never a partial line from a secret.
    const safe = this.clean(this.text.slice(0, end));
    if (safe.length > this.sent) {
      this.print(safe.slice(this.sent).replace(/\n$/, ""));
      this.sent = safe.length;
    }
  }
  finish(content: string, live = true) {
    const rest = this.clean(content).slice(this.sent);
    if (rest && live) this.print(rest);
    this.reset();
    return rest;
  }
  reject() {
    this.reset();
    this.print(
      "Вызов инструмента отклонён из-за неверных аргументов. Запрошено исправление.",
    );
  }
  reset() {
    this.sent = 0;
    this.text = "";
  }
}
