import type { Page } from "playwright-core";

export type BrowserControl = {
  role: "textbox" | "button" | "checkbox";
  index: number;
  field?: string;
  text?: string;
};
export const fieldId = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

// Keep one DOM node across validation, input and verification. Repeating an
// nth() locator after an await can silently redirect input to another field.
export async function interact(
  page: Page,
  { role, index, field, text }: BrowserControl,
  check: () => void,
) {
  const node = await page.getByRole(role).nth(index).elementHandle();
  try {
    // Trial clicks can scroll and run page handlers. Wait without a click.
    if (text === undefined) {
      await node.waitForElementState("stable");
      await node.waitForElementState("enabled");
    } else await node.waitForElementState("editable");
    if (field !== undefined) {
      if (
        !fieldId.test(field) ||
        (await page.locator("#" + field).count()) !== 1 ||
        (await node.getAttribute("id")) !== field
      )
        throw Error("Unexpected browser control");
    }
    const safe = await node.evaluate(
      (element, { role, named }) => {
        if (role === "textbox")
          return (
            element instanceof HTMLTextAreaElement ||
            (element instanceof HTMLInputElement &&
              ["text", "search"].includes(element.type))
          );
        // form-action CSP blocks network submission, but the submit handler
        // could already have run by then. Never activate a submit control.
        const owner = element.closest("button,input");
        if (
          (owner instanceof HTMLButtonElement ||
            owner instanceof HTMLInputElement) &&
          owner.form &&
          ["submit", "image"].includes(owner.type)
        )
          return false;
        if (!named) return true;
        // An ARIA role alone can refer to a label that activates another input.
        if (role === "checkbox")
          return (
            element instanceof HTMLInputElement && element.type === "checkbox"
          );
        return (
          element instanceof HTMLButtonElement ||
          (element instanceof HTMLInputElement && element.type === "button")
        );
      },
      { role, named: field !== undefined },
    );
    if (!safe) throw Error("Unsupported form control");
    check();
    if (text === undefined) return await node.click();
    await node.fill(text);
    check();
    if (
      !(await node.evaluate((element) => element.isConnected)) ||
      (await node.inputValue()) !== text
    )
      throw Error("Browser input verification failed");
  } finally {
    await node.dispose().catch(() => {});
  }
}
