import { Pencil } from "lucide-react";
import { useState } from "react";
import type { TreeNode } from "@api/api-types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";

export function RenameThread({ channelId, node, onSaved }: { channelId: string; node: TreeNode; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [revision, setRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  return <Dialog open={open} onOpenChange={value => { if (saving) return; setOpen(value); if (value) { setTitle(node.label); setRevision(node.title?.revision ?? 0); setError(""); } }}>
    <DialogTrigger asChild><Button variant="ghost" size="icon" aria-label="Rename conversation"><Pencil /></Button></DialogTrigger>
    <DialogContent>
      <DialogHeader><DialogTitle>Rename conversation</DialogTitle><DialogDescription>This name is shared with the Mac app. It does not edit Slack messages or reset the conversation.</DialogDescription></DialogHeader>
      <form onSubmit={async event => {
        event.preventDefault(); setSaving(true); setError("");
        try { await api.renameThread(channelId, node.id, title.trim(), revision); onSaved(); setOpen(false); }
        catch (error) { setError(error instanceof Error ? error.message : "Renaming failed."); onSaved(); }
        finally { setSaving(false); }
      }} className="space-y-4">
        <label className="block space-y-2 text-sm">Conversation name<Input autoFocus value={title} maxLength={120} onChange={event => setTitle(event.target.value)} disabled={saving} /></label>
        {error && <p role="alert" className="text-sm text-destructive">{error} Close and reopen to use the latest title.</p>}
        <div className="flex justify-end gap-2"><Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={saving}>Cancel</Button><Button type="submit" disabled={saving || !title.trim() || !!error}>{saving ? "Saving…" : "Save name"}</Button></div>
      </form>
    </DialogContent>
  </Dialog>;
}
