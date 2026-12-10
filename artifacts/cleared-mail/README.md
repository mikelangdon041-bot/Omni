# Cleared Mail (claude.ai artifact)

Source of the pinned claude.ai page **Cleared Mail**:
https://claude.ai/artifact/BKCD6MEsE6unBm6PKGjA4v (slug `5385ae93-4df3-4b79-862b-a70c3c73dce7`).

`index.html` here is the page source. The page calls the Outlook (Omni MCP), Gmail and
Google Calendar connectors through the artifact's `mcp` capability, so it needs no
server of its own and nothing on the PC.

## Changing it

1. Edit `index.html` and commit it.
2. Publish it to the same artifact (never create a new one, the user has this one pinned):
   - `get_artifact` with the slug above to get the live `version`.
   - `publish_files` with `slug`, `base_version` = that version, and
     `files: [{as: "index.html", path: "<absolute path to this index.html>"}]`.
   - Omitting `capabilities`/contract keeps the stored connector grants.
3. If the change needs a new Outlook tool, add it in `src/lib/mcp/` first, deploy, and
   then add the tool name to the artifact's `mcp` capability declaration.

If the page was edited on claude.ai directly, copy the live version back here first
(`read_artifact`) so this file does not overwrite it.
