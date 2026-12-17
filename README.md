# pi-project-board

A pi extension that gives the agent a markdown-backed Kanban project board.

Boards, columns, and cards are plain `.md` files on disk. The board is therefore readable and
editable by hand, persists across sessions, and can be version-controlled with git — no database,
no server, no migration step.

## Tools

The extension registers eight tools:

| Tool | What it does |
| --- | --- |
| `board_list` | List every board with per-column card counts |
| `card_list` | List cards, filterable by board, column, type, epic, tag, or free-text search |
| `card_get` | Full card content: frontmatter, description, and comments |
| `card_create` | Create a `task` or `epic` card |
| `card_update` | Update title, description, priority, tags, epic parent, or type |
| `card_move` | Move a card to another column, or to another board |
| `card_comment` | Append an authored comment to a card |
| `card_delete` | Delete a card |

Cards are either `task` or `epic`. A card can name an epic as its parent, so a large body of work
can be tracked as a tree.

## Storage layout

The board root is a directory of boards. Each board is a directory of columns, and each column is
a directory of cards:

```
<board root>/
  <board-slug>/
    <column-slug>/
      <card-id>-<title-slug>.md
```

Each card file holds a small YAML-ish frontmatter block followed by `## Description` and
`## Comments` sections. The frontmatter fields are `id`, `board`, `board_name`, `title`, `type`,
`column`, `column_name`, `priority`, `created`, `updated`, `epic`, and `tags`.

Filenames are derived from the card id and title and are renamed automatically when the title
changes — the card id stays stable.

Writes go through pi's file-mutation queue, so concurrent tool calls cannot interleave partial
writes.

## Install

There is no build step and no package manifest. The extension is a single TypeScript file that pi
loads directly, so installation is a copy:

```sh
mkdir -p ~/.pi/agent/extensions/project-board
cp index.ts ~/.pi/agent/extensions/project-board/index.ts
```

pi loads extensions from `~/.pi/agent/extensions/`; start a new session for the tools to be
registered.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PI_PROJECT_BOARD_DIR` | `~/project_board` | Board root directory, resolved via `os.homedir()` |

Point `PI_PROJECT_BOARD_DIR` at an existing directory to open boards you already have, or at a
fresh empty one to start clean.

## Dependencies

`index.ts` imports `Type` from `typebox`, `StringEnum` from `@earendil-works/pi-ai`, and
`defineTool`, `withFileMutationQueue`, and `ExtensionAPI` from `@earendil-works/pi-coding-agent`.
These resolve against the pi harness installation rather than a local `node_modules`, which is why
this repo has no `package.json`.

## Repository contents

| Path | Description |
| --- | --- |
| `index.ts` | The entire extension: tool schemas, handlers, and the markdown storage layer |
| `README.md` | This file |

Board data is deliberately not part of this repository.
