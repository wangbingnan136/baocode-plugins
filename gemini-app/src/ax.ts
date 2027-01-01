// Reads and presses another Mac app's controls through Accessibility, with no compiled helper.
import { dlopen } from "bun:ffi";

const FRAMEWORKS = "/System/Library/Frameworks";
const UTF8 = 0x08000100;

// References are u64, not ptr: short CFStrings are tagged pointers that a JS number would round.
const CF = dlopen(`${FRAMEWORKS}/CoreFoundation.framework/CoreFoundation`, {
  CFStringCreateWithBytes: { args: ["u64", "ptr", "i64", "u32", "bool"], returns: "u64" },
  CFStringGetLength: { args: ["u64"], returns: "i64" },
  CFStringGetCString: { args: ["u64", "ptr", "i64", "u32"], returns: "bool" },
  CFStringGetTypeID: { args: [], returns: "u64" },
  CFArrayGetCount: { args: ["u64"], returns: "i64" },
  CFArrayGetValueAtIndex: { args: ["u64", "i64"], returns: "u64" },
  CFArrayGetTypeID: { args: [], returns: "u64" },
  CFBooleanGetValue: { args: ["u64"], returns: "bool" },
  CFBooleanGetTypeID: { args: [], returns: "u64" },
  CFNumberCreate: { args: ["u64", "i64", "ptr"], returns: "u64" },
  CFNumberGetTypeID: { args: [], returns: "u64" },
  CFNumberGetValue: { args: ["u64", "i64", "ptr"], returns: "bool" },
  CFGetTypeID: { args: ["u64"], returns: "u64" },
  CFEqual: { args: ["u64", "u64"], returns: "bool" },
  CFRetain: { args: ["u64"], returns: "u64" },
  CFRelease: { args: ["u64"], returns: "void" },
}).symbols;

const AX = dlopen(`${FRAMEWORKS}/ApplicationServices.framework/ApplicationServices`, {
  AXIsProcessTrusted: { args: [], returns: "bool" },
  AXUIElementCreateApplication: { args: ["i32"], returns: "u64" },
  AXUIElementGetTypeID: { args: [], returns: "u64" },
  AXUIElementCopyAttributeValue: { args: ["u64", "u64", "ptr"], returns: "i32" },
  AXUIElementSetAttributeValue: { args: ["u64", "u64", "u64"], returns: "i32" },
  AXUIElementPerformAction: { args: ["u64", "u64"], returns: "i32" },
  AXUIElementCopyActionNames: { args: ["u64", "ptr"], returns: "i32" },
  AXUIElementSetMessagingTimeout: { args: ["u64", "f32"], returns: "i32" },
}).symbols;

const TYPE = {
  string: CF.CFStringGetTypeID(),
  array: CF.CFArrayGetTypeID(),
  boolean: CF.CFBooleanGetTypeID(),
  element: AX.AXUIElementGetTypeID(),
};

function createString(text: string): bigint {
  const bytes = Buffer.from(text, "utf8");
  // An empty buffer has no address to pass.
  return CF.CFStringCreateWithBytes(0n, bytes.length ? bytes : Buffer.alloc(1), bytes.length, UTF8, false);
}

function readString(ref: bigint): string {
  const bytes = new Uint8Array(Number(CF.CFStringGetLength(ref)) * 4 + 1);
  if (!CF.CFStringGetCString(ref, bytes, bytes.length, UTF8)) return "";
  return new TextDecoder().decode(bytes.subarray(0, bytes.indexOf(0)));
}

const names = new Map<string, bigint>();
function constant(name: string): bigint {
  let ref = names.get(name);
  if (ref === undefined) names.set(name, (ref = createString(name)));
  return ref;
}

const SINT32 = 3n;
const ONE = CF.CFNumberCreate(0n, SINT32, new Int32Array([1]));
const ZERO = CF.CFNumberCreate(0n, SINT32, new Int32Array([0]));
const NO_ANSWER = -25204;

const released = new FinalizationRegistry<bigint>((ref) => CF.CFRelease(ref));

export const isTrusted = (): boolean => AX.AXIsProcessTrusted();

export class Element {
  /** Takes over one reference to `ref`. */
  constructor(private readonly ref: bigint) {
    released.register(this, ref);
  }

  static application(pid: number): Element {
    const app = new Element(AX.AXUIElementCreateApplication(pid));
    // A Gemini that hangs must not hang us for the system's default of 6 seconds a call.
    AX.AXUIElementSetMessagingTimeout(app.ref, 2);
    return app;
  }

  private read<T>(attribute: string, type: bigint, convert: (ref: bigint) => T): T | null {
    const out = new BigUint64Array(1);
    if (AX.AXUIElementCopyAttributeValue(this.ref, constant(attribute), out) !== 0) return null;
    const ref = out[0]!;
    if (ref === 0n) return null;
    try {
      return CF.CFGetTypeID(ref) === type ? convert(ref) : null;
    } finally {
      CF.CFRelease(ref);
    }
  }

  text(attribute: string): string {
    return this.read(attribute, TYPE.string, readString) ?? "";
  }

  flag(attribute: string): boolean {
    return this.read(attribute, TYPE.boolean, (ref) => CF.CFBooleanGetValue(ref)) ?? false;
  }

  checked(): boolean | null {
    return this.read("AXValue", CF.CFNumberGetTypeID(), (ref) => {
      const value = new Int32Array(1);
      if (!CF.CFNumberGetValue(ref, SINT32, value)) return null;
      return value[0] === 1 ? true : value[0] === 0 ? false : null;
    });
  }

  element(attribute: string): Element | null {
    return this.read(attribute, TYPE.element, (ref) => new Element(CF.CFRetain(ref)));
  }

  elements(attribute = "AXChildren"): Element[] {
    return (
      this.read(attribute, TYPE.array, (ref) =>
        Array.from({ length: Number(CF.CFArrayGetCount(ref)) }, (_, index) =>
          new Element(CF.CFRetain(CF.CFArrayGetValueAtIndex(ref, BigInt(index)))),
        ),
      ) ?? []
    );
  }

  is(other: Element | null): boolean {
    return other !== null && CF.CFEqual(this.ref, other.ref);
  }

  get role(): string {
    return this.text("AXRole");
  }

  get id(): string {
    return this.text("AXIdentifier");
  }

  /** What VoiceOver would call it. */
  get label(): string {
    return this.text("AXDescription") || this.text("AXTitle");
  }

  setText(attribute: string, value: string): boolean {
    const ref = createString(value);
    try {
      return AX.AXUIElementSetAttributeValue(this.ref, constant(attribute), ref) === 0;
    } finally {
      CF.CFRelease(ref);
    }
  }

  /** Turns an attribute on, such as being selected or hidden. */
  turnOn(attribute: string): boolean {
    return AX.AXUIElementSetAttributeValue(this.ref, constant(attribute), ONE) === 0;
  }

  turnOff(attribute: string): boolean {
    return AX.AXUIElementSetAttributeValue(this.ref, constant(attribute), ZERO) === 0;
  }

  /** What `perform` can be asked for; an app's own actions have what it calls them in their names. */
  get actions(): string[] {
    const out = new BigUint64Array(1);
    if (AX.AXUIElementCopyActionNames(this.ref, out) !== 0) return [];
    const ref = out[0]!;
    try {
      return Array.from({ length: Number(CF.CFArrayGetCount(ref)) }, (_, index) => readString(CF.CFArrayGetValueAtIndex(ref, BigInt(index))));
    } finally {
      CF.CFRelease(ref);
    }
  }

  /** True when the app took the action; it may still do nothing visible. */
  perform(action = "AXPress"): boolean {
    const result = AX.AXUIElementPerformAction(this.ref, constant(action));
    // An app that is too busy to answer still gets to it.
    return result === 0 || result === NO_ANSWER;
  }

  /** Presses what opens a menu: the app does not answer until the menu is closed again, so do not wait for it. */
  openMenu(): void {
    AX.AXUIElementSetMessagingTimeout(this.ref, 0.05);
    this.perform();
    AX.AXUIElementSetMessagingTimeout(this.ref, 0);
  }

  /** Depth first; `visit` returns false to skip what is inside an element, "stop" to end the walk. */
  walk(visit: (element: Element, depth: number) => boolean | "stop" | void, depth = 0): boolean {
    const answer = visit(this, depth);
    if (answer === "stop") return true;
    if (answer === false || depth > 60) return false;
    return this.elements().some((child) => child.walk(visit, depth + 1));
  }
}
