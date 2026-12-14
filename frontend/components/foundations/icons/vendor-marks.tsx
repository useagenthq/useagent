import type { ComponentType } from "react";
import { RiChat1Line, RiCpuLine } from "@remixicon/react";
import { cn } from "@/utils/cn";

/**
 * Vendor marks for the engine and model pickers, one shape per vendor so a
 * row is recognisable before its label is read. Named by shape; the shapes
 * are the vendors' own marks: the knot (OpenAI), the starburst (Claude)
 * and the spark (Google Gemini) from the simple-icons set (CC0), the terminal
 * block (OpenCode) and the quad (Pi) from abhishek.it. The pinwheel (Slack,
 * simple-icons, CC0) marks the connector a thread arrived through. All draw in
 * currentColor so they take the row's icon colour like every other icon.
 */

export type MarkProps = { className?: string; "aria-hidden"?: boolean | "true" | "false" };
type IconComponent = ComponentType<MarkProps>;

/** The interlocking knot. */
export function KnotMark({ className, "aria-hidden": ariaHidden = true }: MarkProps) {
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: presentational vendor mark, labelled by its row
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden={ariaHidden} className={cn("size-4", className)}>
      <path d={'M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z'} />
    </svg>
  );
}
/** The twelve-ray starburst. */
export function StarburstMark({ className, "aria-hidden": ariaHidden = true }: MarkProps) {
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: presentational vendor mark, labelled by its row
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden={ariaHidden} className={cn("size-4", className)}>
      <path d={'m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z'} />
    </svg>
  );
}
/** The four-point spark. */
export function SparkMark({ className, "aria-hidden": ariaHidden = true }: MarkProps) {
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: presentational vendor mark, labelled by its row
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden={ariaHidden} className={cn("size-4", className)}>
      <path d={'M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81'} />
    </svg>
  );
}
/** A framed terminal block. */
export function TerminalBlockMark({ className, "aria-hidden": ariaHidden = true }: MarkProps) {
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: presentational vendor mark, labelled by its row
    <svg viewBox="128 96 256 320" fill="currentColor" aria-hidden={ariaHidden} className={cn("size-4", className)}>
      <path d={'M320 224V352H192V224H320Z'} />
      <path d={'M384 416H128V96H384V416ZM320 160H192V352H320V160Z'} fillRule="evenodd" clipRule="evenodd" />
    </svg>
  );
}
/** Four stepped squares. */
export function QuadMark({ className, "aria-hidden": ariaHidden = true }: MarkProps) {
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: presentational vendor mark, labelled by its row
    <svg viewBox="165 165 470 470" fill="currentColor" aria-hidden={ariaHidden} className={cn("size-4", className)}>
      <path d={'M165.29 165.29 H517.36 V400 H400 V517.36 H282.65 V634.72 H165.29 Z M282.65 282.65 V400 H400 V282.65 Z'} fillRule="evenodd" clipRule="evenodd" />
      <path d={'M517.36 400 H634.72 V634.72 H517.36 Z'} />
    </svg>
  );
}

/** The four-pill pinwheel. */
export function PinwheelMark({ className, "aria-hidden": ariaHidden = true }: MarkProps) {
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: presentational vendor mark, labelled by its row
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden={ariaHidden} className={cn("size-4", className)}>
      <path d={'M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zm1.271 0a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313zM8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zm0 1.271a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312zm10.122 2.521a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zm-1.268 0a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312zm-2.523 10.122a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zm0-1.268a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z'} />
    </svg>
  );
}

const MODEL_VENDOR_MARKS: Record<string, IconComponent> = {
  openai: KnotMark,
  anthropic: StarburstMark,
  google: SparkMark,
};

/** Bare ids (the Claude and Codex catalogs, discovered rows) name their family in the first token. */
function familyOfBareId(modelId: string): string {
  const head = modelId.toLowerCase();
  if (head.startsWith("claude")) return "anthropic";
  if (head.startsWith("gpt") || /^o\d/.test(head)) return "openai";
  if (head.startsWith("gemini")) return "google";
  return "";
}

/** The mark for a model id such as `openai/gpt-5.6-luna` or `claude-opus-5`; unknown vendors get a neutral glyph. */
export function vendorMarkForModel(modelId: string): IconComponent {
  const vendor = modelId.includes("/") ? modelId.slice(0, modelId.indexOf("/")) : familyOfBareId(modelId);
  return MODEL_VENDOR_MARKS[vendor] ?? RiCpuLine;
}

const ENGINE_MARKS: Record<string, IconComponent> = {
  codex: KnotMark,
  claude: StarburstMark,
  opencode: TerminalBlockMark,
  pi: QuadMark,
  chat: RiChat1Line,
};

/** The mark for an engine id; unknown engines (inherited names such as "constructor" included) get a neutral glyph. */
export function engineMarkFor(engineId: string): IconComponent {
  return Object.hasOwn(ENGINE_MARKS, engineId) ? ENGINE_MARKS[engineId] : RiCpuLine;
}

const CONNECTOR_MARKS: Record<string, IconComponent> = {
  slack: PinwheelMark,
};
const CONNECTOR_LABELS: Record<string, string> = {
  slack: "Slack",
};

/** The mark for the connector a turn arrived through; unknown connectors get a neutral glyph. */
export function connectorMarkFor(source: string): IconComponent {
  return Object.hasOwn(CONNECTOR_MARKS, source) ? CONNECTOR_MARKS[source] : RiChat1Line;
}

/** The connector's name as people know it; an unknown id reads as itself. */
export function connectorLabel(source: string): string {
  return Object.hasOwn(CONNECTOR_LABELS, source) ? CONNECTOR_LABELS[source] : source;
}
