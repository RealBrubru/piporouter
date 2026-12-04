"use client";

import { useState } from "react";
import PropTypes from "prop-types";
import { Button, Toggle } from "@/shared/components";

const modeLabels = {
  legacy: "Legacy key: connection access is unrestricted.",
  unrestricted: "Connection access is unrestricted.",
  restricted: "Connection access is restricted.",
  invalid: "Connection policy is invalid. Dispatch is blocked.",
};

export default function ConnectionPolicyControls({ apiKey, onSave }) {
  const policy = apiKey.connectionPolicy ?? { mode: "legacy", connectionIds: [] };
  const [open, setOpen] = useState(false);
  const [connections, setConnections] = useState(null);
  const [draft, setDraft] = useState(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const edit = async () => {
    setOpen(true);
    setConnections(null);
    setError("");
    setDraft({
      mode: policy.mode === "legacy" ? "unrestricted" : policy.mode === "invalid" ? "restricted" : policy.mode,
      connectionIds: policy.connectionIds,
    });
    try {
      const response = await fetch("/api/keys/connections", { cache: "no-store" });
      if (!response.ok) {
        setError(response.status === 401 || response.status === 403
          ? "Sign in as administrator to manage connections." : "Could not load connections.");
        return;
      }
      setConnections((await response.json()).connections);
    } catch {
      setError("Could not load connections.");
    }
  };

  const save = async () => {
    setSaving(true);
    setError("");
    try {
      await onSave(draft);
      setOpen(false);
    } catch {
      setError("Could not save the connection restrictions.");
    } finally {
      setSaving(false);
    }
  };

  const toggleConnection = id => setDraft(previous => ({
    ...previous,
    connectionIds: previous.connectionIds.includes(id)
      ? previous.connectionIds.filter(item => item !== id)
      : [...previous.connectionIds, id],
  }));

  return (
    <div className="mt-3 border-t border-border-subtle pt-2">
      <p className="text-xs text-text-muted">{modeLabels[policy.mode]}</p>
      {policy.mode === "restricted" && policy.connectionIds.length === 0 && (
        <p className="text-xs text-warning">No connections are authorized.</p>
      )}
      {!open && <Button size="xs" variant="ghost" onClick={edit}>Edit connection access</Button>}
      {open && (
        <div className="mt-2 flex flex-col gap-2">
          {connections && draft && (
            <>
              <Toggle size="sm" label="Restrict connections" checked={draft.mode === "restricted"}
                onChange={enabled => setDraft({ mode: enabled ? "restricted" : "unrestricted", connectionIds: [] })} />
              {draft.mode === "restricted" && (
                <>
                  <p className="text-xs text-text-muted">Restricted keys support direct OpenAI chat only.</p>
                  <div className="max-h-48 space-y-1 overflow-y-auto">
                    {connections.map(connection => {
                      const checked = draft.connectionIds.includes(connection.id);
                      return (
                        <label key={connection.id} className="flex items-center gap-2 text-xs">
                          <input type="checkbox" checked={checked}
                            disabled={(!connection.active || !connection.supported) && !checked}
                            onChange={() => toggleConnection(connection.id)} />
                          <span className="break-all">{connection.name} · {connection.provider}</span>
                          {(!connection.active || !connection.supported || connection.unavailable) && <span className="text-text-muted">Unavailable</span>}
                        </label>
                      );
                    })}
                    {draft.connectionIds.filter(id => !connections.some(connection => connection.id === id)).map(id => (
                      <label key={id} className="flex items-center gap-2 text-xs text-text-muted">
                        <input type="checkbox" checked onChange={() => toggleConnection(id)} />
                        <span>Removed connection</span><code className="break-all">{id}</code>
                      </label>
                    ))}
                  </div>
                  {!connections.some(connection => connection.active && connection.supported && draft.connectionIds.includes(connection.id)) && (
                    <p className="text-xs text-warning">No eligible connections are available.</p>
                  )}
                </>
              )}
            </>
          )}
          {error && <p role="alert" className="text-xs text-danger">{error}</p>}
          <div className="flex gap-2">
            {connections && <Button size="xs" loading={saving} onClick={save}>Save connection access</Button>}
            <Button size="xs" disabled={saving} variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
          </div>
        </div>
      )}
    </div>
  );
}

ConnectionPolicyControls.propTypes = {
  apiKey: PropTypes.object.isRequired,
  onSave: PropTypes.func.isRequired,
};
