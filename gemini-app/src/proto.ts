// Reads protobuf messages without their schema: Gemini does not publish the one it saves chats in.

type Field = number | Uint8Array;

export class Message {
  private readonly fields = new Map<number, Field[]>();

  /** Throws on bytes that are not a message. */
  constructor(bytes: Uint8Array) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let at = 0;
    // Numbers beyond 2^53 lose their last digits: only ids and hashes are that large, and none is read.
    const varint = () => {
      let value = 0;
      for (let scale = 1; ; scale *= 128) {
        const byte = view.getUint8(at++);
        value += (byte & 0x7f) * scale;
        if (byte < 0x80) return value;
      }
    };
    while (at < bytes.length) {
      const tag = varint();
      let field: Field;
      switch (tag % 8) {
        case 0:
          field = varint();
          break;
        case 1:
          field = view.getFloat64(at, true);
          at += 8;
          break;
        case 2: {
          const length = varint();
          if (at + length > bytes.length) throw new RangeError("Field runs past the end of its message");
          field = bytes.subarray(at, (at += length));
          break;
        }
        case 5:
          field = view.getFloat32(at, true);
          at += 4;
          break;
        default:
          throw new RangeError(`Unknown wire type ${tag % 8}`);
      }
      const number = Math.floor(tag / 8);
      const known = this.fields.get(number);
      if (known) known.push(field);
      else this.fields.set(number, [field]);
    }
  }

  get numbers(): number[] {
    return [...this.fields.keys()];
  }

  number(field: number): number {
    const value = this.fields.get(field)?.at(-1);
    return typeof value === "number" ? value : 0;
  }

  bytes(field: number): Uint8Array[] {
    return (this.fields.get(field) ?? []).filter((value) => typeof value !== "number");
  }

  text(field: number): string {
    const value = this.bytes(field).at(-1);
    return value ? new TextDecoder().decode(value) : "";
  }

  messages(field: number): Message[] {
    return this.bytes(field).map((value) => new Message(value));
  }

  /** The message at the end of a path of fields, or an empty one. */
  at(...path: number[]): Message {
    let message: Message = this;
    for (const field of path) message = message.messages(field).at(-1) ?? EMPTY;
    return message;
  }
}

const EMPTY = new Message(new Uint8Array());
