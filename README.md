# Git Obs Sync

Sync an Obsidian vault between Windows and iPhone through a **private GitHub repo**. No local Git or server setup. Each device uses the GitHub API.

```mermaid
flowchart LR
    W[Windows] <-->|Files| G[(Private GitHub repo)]
    G <-->|Files| I[iPhone]
```

## Set up

1. Back up your vault. Create an **empty private repo** for notes. Keep the public plugin repo separate.
2. [Create a fine-grained token](https://github.com/settings/personal-access-tokens/new). Select only the notes repo and give **Contents → Read and write**.
3. On Windows, install [BRAT](https://community.obsidian.md/plugins/obsidian42-brat). Run **BRAT → Add a beta plugin** and enter `droppenheimer27/git-obs-sync`. Enable **Git Obs Sync**.
4. Open **Settings → Git Obs Sync**. Enter `owner/repo`, create or select your token in Obsidian's secret storage, then **Preview files → Upload and connect**. Wait for **Synced**.
5. On iPhone, create an empty local vault. Repeat steps 3–4 with the same notes repo. Choose **Connect and sync**.

Use Obsidian 1.11.5 or later. Set the token on each device. BRAT needs no notes token. Use one sync service per vault.

## Daily use

| Action | Result |
| --- | --- |
| Edit, rename or delete | One commit after 30 seconds without edits |
| Open or return to Obsidian | Check GitHub and resume pending work |
| **Pull** ↓ | Receive changes only |
| **Sync now** | Send and receive without waiting |
| **Show status and conflicts** | Review differences and skipped files |

Before switching devices, run **Sync now** and wait for success. iOS may stop a send when you leave the app. Offline edits stay on the device and retry on return.

## Protect your notes

- Sync saves open drafts first. An older or rewritten branch cannot replace your notes. If GitHub rejects an update (422), the plugin checks the branch again and keeps your local edits.
- Before uploading, replacing or deleting a Markdown note, the plugin keeps a local copy. Find up to 10 copies per note in `.obsidian/git-obs-sync-recovery/`. To restore one, copy it outside the vault first and open it as text.

## Conflicts and limits

- Independent Markdown edits merge automatically. For overlaps, choose **Use local**, **Use GitHub** or **Keep both**. The last option saves your copy beside the original. Other files sync while you decide.
- Notes, Canvas, Bases and attachments use the default branch. Hidden paths, Obsidian settings and trash stay local. Keep secrets outside your vault.
- Files over 100 MB, unsafe names and unsupported Git entries appear as skipped. Large uploads take time. Git LFS is unsupported.
- Deletions sync. A file missing without a recorded local deletion needs review. Deleted content can remain in Git history.

## Build

Use Node.js 24 and run `npm ci`, then `npm run check` to type-check, build and test. For a manual install, copy `main.js`, `manifest.json` and `styles.css` to `.obsidian/plugins/git-obs-sync/`.

[Releases](https://github.com/droppenheimer27/git-obs-sync/releases) · [MIT](LICENSE)
