import { ensure, validId } from "./transport.js";
import type { ModelEvent } from "./types.js";

type Wire = Record<string, any>;
type Fragment = {
  id: string;
  index: number;
  block?: number;
  field: "arguments" | "text" | "refusal";
  value: string;
  done: boolean;
  partDone: boolean;
};
type Delta = Extract<ModelEvent, { type: "tool.delta" | "text.delta" }>;

function messageText(item: Wire, structured: boolean) {
  ensure(
    (item.status === undefined || item.status === "completed") &&
      Array.isArray(item.content),
  );
  let text = "";
  for (const block of item.content) {
    if (block.type === "refusal" || block.refusal !== undefined) {
      ensure(
        !structured &&
          block.text === undefined &&
          typeof block.refusal === "string",
      );
      text += block.refusal;
    } else {
      ensure(
        (block.type === undefined || block.type === "output_text") &&
          typeof block.text === "string",
      );
      text += block.text;
    }
  }
  return text;
}

function checkItem(earlier: Wire, item: Wire) {
  ensure(item && earlier.type === item.type && earlier.id === item.id);
  if (earlier.type === "function_call") {
    ensure(earlier.call_id === item.call_id && earlier.name === item.name);
    if (earlier.arguments !== undefined)
      ensure(
        typeof earlier.arguments === "string" &&
          typeof item.arguments === "string" &&
          item.arguments.startsWith(earlier.arguments),
      );
  }
}

// Responses repeats output at three levels: fragments, item boundaries and
// the complete response. Only the complete packet supplies replay state.
// Check each preceding observation against it before releasing any calls.
export class ResponseStream {
  private items = new Map<number, { item: Wire; done: boolean }>();
  private fragments = new Map<string, Fragment>();

  read(frame: Wire): Delta | undefined {
    const { type, item, output_index: index } = frame;
    ensure(
      validId(type) &&
        !["response.failed", "response.incomplete", "error"].includes(type),
    );
    if (
      type === "response.output_item.added" ||
      type === "response.output_item.done"
    ) {
      const done = type === "response.output_item.done";
      ensure(Number.isSafeInteger(index) && index >= 0 && validId(item?.id));
      ensure(item.role === undefined || item.role === "assistant");
      const prior = this.items.get(index);
      if (prior) {
        ensure(done && !prior.done);
        checkItem(prior.item, item);
      }
      if (item.type === "function_call")
        ensure(validId(item.name) && validId(item.call_id));
      this.items.set(index, { item, done });
      return;
    }

    let field: Fragment["field"];
    switch (type) {
      case "response.function_call_arguments.delta":
      case "response.function_call_arguments.done":
        field = "arguments";
        break;
      case "response.output_text.delta":
      case "response.output_text.done":
        field = "text";
        break;
      case "response.refusal.delta":
      case "response.refusal.done":
        field = "refusal";
        break;
      case "response.content_part.done":
        ensure(["output_text", "refusal"].includes(frame.part?.type));
        field = frame.part.type === "output_text" ? "text" : "refusal";
        break;
      default:
        return;
    }
    const done = type.endsWith(".done");
    const partDone = type === "response.content_part.done";
    const value = partDone
      ? frame.part[field]
      : done
        ? frame[field]
        : frame.delta;
    ensure(typeof value === "string");
    const tool = field === "arguments";
    const block = tool ? undefined : frame.content_index;
    // Some compatible servers omit coordinates on plain text deltas.
    // Their joined text must still match the whole answer at completion.
    if (
      !tool &&
      !done &&
      index === undefined &&
      block === undefined &&
      frame.item_id === undefined
    )
      return { type: "text.delta", text: value };
    ensure(
      Number.isSafeInteger(index) &&
        index >= 0 &&
        !this.items.get(index)?.done &&
        validId(frame.item_id) &&
        (tool || (Number.isSafeInteger(block) && block >= 0)),
    );
    const key = index + "/" + (block ?? "arguments");
    const prior = this.fragments.get(key);
    if (prior)
      ensure(
        (!prior.done || (partDone && !prior.partDone)) &&
          prior.id === frame.item_id &&
          prior.field === field &&
          (!done || prior.value === value),
      );
    this.fragments.set(key, {
      id: frame.item_id,
      index,
      block,
      field,
      done,
      partDone,
      value: done ? value : (prior?.value ?? "") + value,
    });
    if (!done)
      return tool
        ? { type: "tool.delta", index, delta: value }
        : { type: "text.delta", text: value };
  }

  finish(output: Wire[], structured: boolean) {
    for (const [index, { item, done }] of this.items) {
      const final = output[index];
      checkItem(item, final);
      if (!done) continue;
      if (item.type === "function_call")
        ensure(
          (item.status === undefined || item.status === "completed") &&
            item.arguments === final.arguments,
        );
      if (item.type === "message")
        ensure(
          messageText(item, structured) === messageText(final, structured),
        );
    }
    for (const { id, index, block, field, value } of this.fragments.values()) {
      const item = output[index];
      ensure(item?.id === id);
      if (block === undefined)
        ensure(item.type === "function_call" && item.arguments === value);
      else
        ensure(
          item.type === "message" && item.content?.[block]?.[field] === value,
        );
    }
    const ids = new Set<string>();
    let text = "";
    const calls: { name: string; args: string; id: string }[] = [];
    for (const item of output) {
      if (item.id !== undefined) {
        ensure(validId(item.id) && !ids.has(item.id));
        ids.add(item.id);
      }
      ensure(["message", "reasoning", "function_call"].includes(item.type));
      ensure(item.role === undefined || item.role === "assistant");
      if (item.type === "function_call") {
        ensure(item.status === undefined || item.status === "completed");
        ensure(calls.length < 128);
        calls.push({ name: item.name, id: item.call_id, args: item.arguments });
      }
      if (item.type === "message") text += messageText(item, structured);
    }
    return { text, calls };
  }
}
