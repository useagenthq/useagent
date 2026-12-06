import { useState } from "react";
import {
  DEFAULT_USEAGENT_ORIGIN,
  generateUseInUseAgentBadge,
} from "../lib/use-in-useagent-badge";

export default function UseInUseAgentBadge() {
  const [skill, setSkill] = useState("");
  const [origin, setOrigin] = useState(DEFAULT_USEAGENT_ORIGIN);
  const [status, setStatus] = useState("");
  const result = skill.trim() ? generateUseInUseAgentBadge(skill, origin) : null;
  const skillError = result?.ok === false && result.field === "skill" ? result.message : null;
  const originError = result?.ok === false && result.field === "origin" ? result.message : null;

  const copy = async (kind: "Markdown" | "HTML", value: string) => {
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) throw new Error();
      await navigator.clipboard.writeText(value);
      setStatus(`Copied ${kind}`);
    } catch {
      setStatus("Could not copy. Select the text and copy it.");
    }
  };

  return (
    <section className="use-badge-maker" aria-label="Use in UseAgent badge maker">
      <div className="use-badge-field">
        <label htmlFor="use-badge-skill">Skill link</label>
        <input
          id="use-badge-skill"
          type="text"
          value={skill}
          placeholder="https://github.com/owner/repo"
          aria-invalid={skillError ? true : undefined}
          aria-describedby={skillError ? "use-badge-skill-error" : "use-badge-skill-hint"}
          onChange={(event) => {
            setSkill(event.target.value);
            setStatus("");
          }}
        />
        {skillError ? (
          <p id="use-badge-skill-error" className="use-badge-error">
            {skillError}
          </p>
        ) : (
          <p id="use-badge-skill-hint" className="use-badge-hint">
            Paste a public GitHub repository, folder, or SKILL.md link.
          </p>
        )}
      </div>

      <div className="use-badge-field">
        <label htmlFor="use-badge-origin">UseAgent address</label>
        <input
          id="use-badge-origin"
          type="text"
          value={origin}
          aria-invalid={originError ? true : undefined}
          aria-describedby={originError ? "use-badge-origin-error" : "use-badge-origin-hint"}
          onChange={(event) => {
            setOrigin(event.target.value);
            setStatus("");
          }}
        />
        {originError ? (
          <p id="use-badge-origin-error" className="use-badge-error">
            {originError}
          </p>
        ) : (
          <p id="use-badge-origin-hint" className="use-badge-hint">
            Self-hosted deployments should use their own address.
          </p>
        )}
      </div>

      {result?.ok ? (
        <div className="use-badge-output">
          <a href={result.link} className="use-badge-preview">
            <img src="/badges/use-in-useagent.svg" alt="Use in UseAgent" width="127" height="20" />
          </a>
          <Snippet label="Markdown" value={result.markdown} onCopy={copy} />
          <Snippet label="HTML" value={result.html} onCopy={copy} />
        </div>
      ) : null}

      <p role="status" className="use-badge-status">
        {status}
      </p>

      <style>{`
        .use-badge-maker { display: grid; gap: 1rem; margin-block: 1rem 2rem; padding: 1rem; border: 1px solid var(--blume-border); border-radius: var(--blume-radius); background: var(--blume-muted); color: var(--blume-foreground); }
        .use-badge-field { display: grid; gap: .375rem; }
        .use-badge-field label, .use-badge-snippet strong { color: var(--blume-foreground); font-size: .875rem; font-weight: 600; }
        .use-badge-field input { width: 100%; box-sizing: border-box; padding: .625rem .75rem; border: 1px solid var(--blume-border); border-radius: .375rem; background: var(--blume-code-background); color: var(--blume-foreground); font: inherit; }
        .use-badge-field input[aria-invalid="true"] { border-color: #c62828; }
        .use-badge-field input:focus-visible, .use-badge-maker button:focus-visible, .use-badge-preview:focus-visible { outline: 3px solid var(--docs-accent-text); outline-offset: 2px; }
        .use-badge-hint, .use-badge-error, .use-badge-status { min-height: 1.25rem; margin: 0; font-size: .8125rem; }
        .use-badge-hint, .use-badge-status { color: var(--blume-muted-foreground); }
        .use-badge-error { color: #c62828; }
        .use-badge-output { display: grid; gap: 1rem; }
        .use-badge-preview { width: fit-content; line-height: 0; }
        .use-badge-snippet { display: grid; grid-template-columns: 1fr auto; gap: .5rem; align-items: center; }
        .use-badge-snippet pre { grid-column: 1 / -1; margin: 0; padding: .75rem; white-space: pre-wrap; overflow-wrap: anywhere; }
        .use-badge-snippet pre code { padding: 0; border: 0; background: none; font-size: inherit; }
        .use-badge-maker button { padding: .375rem .625rem; border: 1px solid var(--blume-border); border-radius: .375rem; background: var(--blume-code-background); color: var(--blume-foreground); cursor: pointer; font: inherit; }
        :root[data-theme="dark"] .use-badge-error { color: #ff8a80; }
        @media (forced-colors: active) { .use-badge-field input[aria-invalid="true"] { border-color: Mark; } }
      `}</style>
    </section>
  );
}

function Snippet({
  label,
  value,
  onCopy,
}: {
  label: "Markdown" | "HTML";
  value: string;
  onCopy: (label: "Markdown" | "HTML", value: string) => Promise<void>;
}) {
  return (
    <div className="use-badge-snippet">
      <strong>{label}</strong>
      <button type="button" onClick={() => void onCopy(label, value)}>
        Copy
      </button>
      <pre>
        <code>{value}</code>
      </pre>
    </div>
  );
}
