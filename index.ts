/**
 * Project Board extension
 *
 * Exposes tools for interacting with a markdown-based project board stored as:
 *   <root>/<board-slug>/<column-slug>/<card-id>-<title-slug>.md
 *
 * Root directory: env PI_PROJECT_BOARD_DIR, default ~/project_board
 */

import { readdir, readFile, writeFile, mkdir, unlink, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  defineTool,
  withFileMutationQueue,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const DEFAULT_ROOT = join(homedir(), "project_board");

function rootDir(): string {
  return process.env.PI_PROJECT_BOARD_DIR || DEFAULT_ROOT;
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "card";
}

function humanize(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function nowIso(): string {
  return new Date().toISOString();
}

function genId(): string {
  return `card-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// ---------------------------------------------------------------------------
// Card model + tolerant parsing
// ---------------------------------------------------------------------------

interface Comment {
  author: string;
  date: string;
  body: string;
}

interface Card {
  id: string;
  board: string;
  board_name: string | null;
  title: string;
  type: string;
  column: string;
  column_name: string | null;
  priority: string | number | null;
  created: string | null;
  updated: string | null;
  epic: string | null;
  tags: string[];
  description: string;
  comments: Comment[];
  path: string; // absolute file path
}

function parseScalar(raw: string): string | number | null | string[] {
  let v = raw.trim();
  if (v === "" || v === "null" || v === "~") return null;
  if (v.startsWith("[") && v.endsWith("]")) {
    const inner = v.slice(1, -1).trim();
    if (!inner) return [];
    return inner
      .split(",")
      .map((s) => s.trim().replace(/^["']|["']$/g, ""))
      .filter(Boolean);
  }
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  return v.replace(/^"(.*)"$/s, "$1").replace(/^'(.*)'$/s, "$1");
}

function parseFrontmatter(raw: string): { fm: Record<string, unknown>; body: string } {
  const fm: Record<string, unknown> = {};
  const lines = raw.split(/\r?\n/);
  let i = 0;
  // skip leading blank lines
  while (i < lines.length && lines[i].trim() === "") i++;
  if (lines[i]?.trim() !== "---") return { fm, body: raw };
  i++;
  let currentKey: string | null = null;
  let listBuf: string[] | null = null;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "---") {
      if (currentKey && listBuf) fm[currentKey] = listBuf;
      return { fm, body: lines.slice(i + 1).join("\n") };
    }
    const m = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (m) {
      if (currentKey && listBuf) fm[currentKey] = listBuf;
      listBuf = null;
      currentKey = m[1];
      const rest = m[2];
      if (rest.trim() === "") {
        // possibly a YAML block list on following lines
        listBuf = [];
      } else if (rest.trimStart().startsWith("- ")) {
        listBuf = [rest.trim().replace(/^-\s*/, "")];
      } else {
        currentKey = null;
        fm[m[1]] = parseScalar(rest);
      }
    } else if (listBuf && /^\s*-\s+/.test(line)) {
      listBuf.push(line.trim().replace(/^-\s*/, "").replace(/^["']|["']$/g, ""));
    } else if (listBuf && line.trim() === "") {
      // blank line inside potential list; keep buffer, decide later
    } else {
      if (currentKey && listBuf) fm[currentKey] = listBuf;
      listBuf = null;
      currentKey = null;
    }
  }
  if (currentKey && listBuf) fm[currentKey] = listBuf;
  return { fm, body: "" };
}

function parseBody(body: string): { description: string; comments: Comment[] } {
  const comments: Comment[] = [];
  let description = "";
  // Split on section headings
  const descMatch = body.match(/^##\s*Description\s*$/m);
  const comMatch = body.match(/^##\s*Comments\s*$/m);
  if (descMatch && comMatch && comMatch.index !== undefined && descMatch.index !== undefined) {
    description = body.slice(descMatch.index + descMatch[0].length, comMatch.index).trim();
    const comBody = body.slice(comMatch.index + comMatch[0].length);
    const parts = comBody.split(/^###\s+/m).slice(1);
    for (const part of parts) {
      const nl = part.indexOf("\n");
      const header = nl === -1 ? part : part.slice(0, nl);
      const text = nl === -1 ? "" : part.slice(nl + 1).trim();
      // header: "<author> — <date>" (tolerate " - " too)
      let author = header.trim();
      let date = "";
      const dash = header.match(/^(.*?)\s+(?:—|-{1,2})\s+(.*)$/);
      if (dash) {
        author = dash[1].trim();
        date = dash[2].trim();
      }
      comments.push({ author, date, body: text });
    }
  } else if (descMatch) {
    description = body.slice(descMatch.index + descMatch[0].length).trim();
  } else {
    description = body.trim();
  }
  return { description, comments };
}

function cardFromRaw(raw: string, path: string, fallbackId: string): Card {
  const { fm, body } = parseFrontmatter(raw);
  const { description, comments } = parseBody(body);
  const str = (v: unknown): string | null =>
    v === null || v === undefined ? null : Array.isArray(v) ? null : String(v);
  const tagsRaw = fm.tags;
  const tags = Array.isArray(tagsRaw)
    ? tagsRaw.map(String)
    : typeof tagsRaw === "string" && tagsRaw
      ? [tagsRaw]
      : [];
  const title = str(fm.title) ?? "";
  const board = str(fm.board) ?? "";
  const column = str(fm.column) ?? "";
  return {
    id: str(fm.id) ?? fallbackId,
    board,
    board_name: str(fm.board_name),
    title,
    type: str(fm.type) ?? "task",
    column,
    column_name: str(fm.column_name),
    priority: (str(fm.priority) as string | null) ?? (typeof fm.priority === "number" ? fm.priority : null),
    created: str(fm.created),
    updated: str(fm.updated),
    epic: str(fm.epic),
    tags,
    description,
    comments,
    path,
  };
}

function serializeCard(card: Card): string {
  const q = (s: string | null): string => (s === null ? "null" : JSON.stringify(s));
  const tags = card.tags.length ? `[${card.tags.map((t) => JSON.stringify(t)).join(", ")}]` : "[]";
  const priority =
    card.priority === null || card.priority === undefined
      ? "null"
      : typeof card.priority === "number"
        ? String(card.priority)
        : JSON.stringify(card.priority);
  const lines = [
    "---",
    `id: ${card.id}`,
    `board: ${card.board}`,
    `board_name: ${q(card.board_name)}`,
    `title: ${q(card.title)}`,
    `type: ${card.type}`,
    `column: ${card.column}`,
    `column_name: ${q(card.column_name)}`,
    `priority: ${priority}`,
    `created: ${card.created ?? "null"}`,
    `updated: ${card.updated ?? "null"}`,
    `epic: ${card.epic ?? "null"}`,
    `tags: ${tags}`,
    "---",
    "",
    "## Description",
    "",
    card.description || "",
    "",
    "## Comments",
    "",
  ];
  for (const c of card.comments) {
    lines.push(`### ${c.author} — ${c.date}`, "", c.body, "");
  }
  return lines.join("\n").replace(/\n+$/, "") + "\n";
}

function cardFileName(card: Pick<Card, "id" | "title">): string {
  return `${card.id}-${slugify(card.title)}.md`;
}

// ---------------------------------------------------------------------------
// Filesystem operations
// ---------------------------------------------------------------------------

async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function listBoards(): Promise<string[]> {
  const root = rootDir();
  if (!(await pathExists(root))) return [];
  const entries = await readdir(root, { withFileTypes: true });
  return entries.filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).sort();
}

async function listColumns(board: string): Promise<string[]> {
  const dir = join(rootDir(), board);
  if (!(await pathExists(dir))) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).sort();
}

async function loadCard(path: string): Promise<Card> {
  const raw = await readFile(path, "utf8");
  const fallbackId = path.split("/").pop()!.replace(/\.md$/, "").replace(/-[^-]+$/, "");
  return cardFromRaw(raw, path, fallbackId);
}

/** Load all cards in a board (optionally restricted to one column). */
async function loadBoardCards(board: string, column?: string): Promise<Card[]> {
  const boardDir = join(rootDir(), board);
  if (!(await pathExists(boardDir))) return [];
  const columns = column ? [column] : await listColumns(board);
  const cards: Card[] = [];
  for (const col of columns) {
    const colDir = join(boardDir, col);
    if (!(await pathExists(colDir))) continue;
    const files = (await readdir(colDir)).filter((f) => f.endsWith(".md"));
    for (const f of files) {
      try {
        cards.push(await loadCard(join(colDir, f)));
      } catch {
        // skip unreadable files
      }
    }
  }
  return cards;
}

async function loadAllCards(): Promise<Card[]> {
  const boards = await listBoards();
  const all: Card[] = [];
  for (const b of boards) all.push(...(await loadBoardCards(b)));
  return all;
}

async function findCard(board: string | undefined, id: string): Promise<Card> {
  if (board) {
    const cards = await loadBoardCards(board);
    const card = cards.find((c) => c.id === id);
    if (!card) throw new Error(`Card '${id}' not found in board '${board}'`);
    return card;
  }
  const all = await loadAllCards();
  const matches = all.filter((c) => c.id === id);
  if (matches.length === 0) throw new Error(`Card '${id}' not found`);
  if (matches.length > 1) {
    throw new Error(
      `Card id '${id}' is not unique across boards (${matches.map((m) => m.board).join(", ")}); pass board to disambiguate`,
    );
  }
  return matches[0];
}

function summary(card: Card) {
  return {
    id: card.id,
    board: card.board,
    title: card.title,
    type: card.type,
    column: card.column,
    priority: card.priority,
    epic: card.epic,
    tags: card.tags,
    updated: card.updated,
  };
}

function jsonResult(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }], details: data };
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const board_list = defineTool({
  name: "board_list",
  label: "Board List",
  description:
    "List all project boards (subdirectories of the project board root) with per-column card counts.",
  promptSnippet: "List project boards with per-column card counts",
  parameters: Type.Object({}),
  async execute() {
    const boards = await listBoards();
    const result = [];
    for (const board of boards) {
      const columns = await listColumns(board);
      const counts: Record<string, number> = {};
      let total = 0;
      for (const col of columns) {
        const cards = await loadBoardCards(board, col);
        counts[col] = cards.length;
        total += cards.length;
      }
      result.push({ board, board_name: humanize(board), columns: counts, total });
    }
    return jsonResult({ root: rootDir(), boards: result });
  },
});

const card_listSchema = Type.Object({
  board: Type.Optional(Type.String({ description: "Board slug to search (omit for all boards)" })),
  column: Type.Optional(Type.String({ description: "Filter by column slug" })),
  type: Type.Optional(StringEnum(["task", "epic"] as const, { description: "Filter by card type" })),
  epic: Type.Optional(Type.String({ description: "Filter by parent epic card id" })),
  tag: Type.Optional(Type.String({ description: "Filter by tag" })),
  search: Type.Optional(Type.String({ description: "Free-text search over title and description" })),
});

const card_list = defineTool({
  name: "card_list",
  label: "Card List",
  description:
    "List cards with optional filters (board, column, type, epic parent id, tag, free-text search over title/description). Returns compact summaries.",
  promptSnippet: "List/filter project board cards",
  parameters: card_listSchema,
  async execute(_id, params) {
    let cards: Card[];
    if (params.board) cards = await loadBoardCards(params.board, params.column);
    else cards = await loadAllCards();
    if (params.column && !params.board) cards = cards.filter((c) => c.column === params.column);
    if (params.type) cards = cards.filter((c) => c.type === params.type);
    if (params.epic) cards = cards.filter((c) => c.epic === params.epic);
    if (params.tag) cards = cards.filter((c) => c.tags.includes(params.tag!));
    if (params.search) {
      const q = params.search.toLowerCase();
      cards = cards.filter(
        (c) => c.title.toLowerCase().includes(q) || c.description.toLowerCase().includes(q),
      );
    }
    cards.sort((a, b) => (b.updated ?? "").localeCompare(a.updated ?? ""));
    return jsonResult({ count: cards.length, cards: cards.map(summary) });
  },
});

const card_get = defineTool({
  name: "card_get",
  label: "Card Get",
  description:
    "Get full card content (frontmatter fields, description, comments) by board + id, or by id alone if unique across boards.",
  promptSnippet: "Get full content of a project board card",
  parameters: Type.Object({
    board: Type.Optional(Type.String({ description: "Board slug (required if id is not unique)" })),
    id: Type.String({ description: "Card id" }),
  }),
  async execute(_id, params) {
    const card = await findCard(params.board, params.id);
    return jsonResult({
      ...summary(card),
      board_name: card.board_name,
      column_name: card.column_name,
      created: card.created,
      description: card.description,
      comments: card.comments,
      path: card.path,
    });
  },
});

const card_create = defineTool({
  name: "card_create",
  label: "Card Create",
  description:
    "Create a new card on the board. Generates the filename <id>-<title-slug>.md and sets created/updated timestamps.",
  promptSnippet: "Create a new project board card",
  parameters: Type.Object({
    board: Type.String({ description: "Board slug (created if missing)" }),
    column: Type.String({ description: "Column slug (created if missing)" }),
    title: Type.String({ description: "Card title" }),
    type: Type.Optional(StringEnum(["task", "epic"] as const, { description: "Card type (default task)" })),
    description: Type.Optional(Type.String({ description: "Description text" })),
    priority: Type.Optional(Type.String({ description: "Priority value (e.g. high/medium/low)" })),
    epic: Type.Optional(Type.String({ description: "Parent epic card id" })),
    tags: Type.Optional(Type.Array(Type.String(), { description: "Tags" })),
    id: Type.Optional(Type.String({ description: "Card id (auto-generated if omitted)" })),
  }),
  async execute(_id, params) {
    const id = params.id?.trim() || genId();
    const targetPath = join(rootDir(), params.board, params.column, `${id}-${slugify(params.title)}.md`);
    return withFileMutationQueue(targetPath, async () => {
      const now = nowIso();
      const card: Card = {
        id,
        board: params.board,
        board_name: humanize(params.board),
        title: params.title,
        type: params.type ?? "task",
        column: params.column,
        column_name: humanize(params.column),
        priority: params.priority ?? null,
        created: now,
        updated: now,
        epic: params.epic ?? null,
        tags: params.tags ?? [],
        description: params.description ?? "",
        comments: [],
        path: "",
      };
      const dir = join(rootDir(), params.board, params.column);
      await mkdir(dir, { recursive: true });
      if (await pathExists(targetPath)) throw new Error(`File already exists: ${targetPath}`);
      card.path = targetPath;
      await writeFile(targetPath, serializeCard(card), "utf8");
      return jsonResult({ created: summary(card), path: targetPath });
    });
  },
});

const card_update = defineTool({
  name: "card_update",
  label: "Card Update",
  description:
    "Update card fields (title, description, priority, tags, epic, type). Bumps updated; renames the file if the title changes (id stays stable).",
  promptSnippet: "Update fields of a project board card",
  parameters: Type.Object({
    board: Type.String({ description: "Board slug" }),
    id: Type.String({ description: "Card id" }),
    title: Type.Optional(Type.String({ description: "New title" })),
    description: Type.Optional(Type.String({ description: "New description" })),
    priority: Type.Optional(Type.String({ description: "New priority (empty string clears)" })),
    tags: Type.Optional(Type.Array(Type.String(), { description: "New tag list" })),
    epic: Type.Optional(Type.String({ description: "New parent epic id (empty string clears)" })),
    type: Type.Optional(StringEnum(["task", "epic"] as const)),
  }),
  async execute(_id, params) {
    const card = await findCard(params.board, params.id);
    return withFileMutationQueue(card.path, async () => {
      const oldPath = card.path;
      if (params.title !== undefined && params.title !== card.title) card.title = params.title;
      if (params.description !== undefined) card.description = params.description;
      if (params.priority !== undefined) card.priority = params.priority === "" ? null : params.priority;
      if (params.tags !== undefined) card.tags = params.tags;
      if (params.epic !== undefined) card.epic = params.epic === "" ? null : params.epic;
      if (params.type !== undefined) card.type = params.type;
      card.updated = nowIso();
      const newPath = join(dirname(oldPath), cardFileName(card));
      await writeFile(newPath, serializeCard(card), "utf8");
      if (newPath !== oldPath) await unlink(oldPath);
      card.path = newPath;
      return jsonResult({ updated: summary(card), path: newPath, renamed: newPath !== oldPath });
    });
  },
});

const card_move = defineTool({
  name: "card_move",
  label: "Card Move",
  description:
    "Move a card to another column (and optionally another board). Updates frontmatter and file location, bumps updated.",
  promptSnippet: "Move a project board card to another column or board",
  parameters: Type.Object({
    board: Type.String({ description: "Current board slug" }),
    id: Type.String({ description: "Card id" }),
    column: Type.String({ description: "Target column slug" }),
    to_board: Type.Optional(Type.String({ description: "Target board slug (omit to keep current board)" })),
  }),
  async execute(_id, params) {
    const card = await findCard(params.board, params.id);
    return withFileMutationQueue(card.path, async () => {
      const oldPath = card.path;
      const toBoard = params.to_board ?? card.board;
      card.board = toBoard;
      card.board_name = humanize(toBoard);
      card.column = params.column;
      card.column_name = humanize(params.column);
      card.updated = nowIso();
      const dir = join(rootDir(), toBoard, params.column);
      await mkdir(dir, { recursive: true });
      const newPath = join(dir, cardFileName(card));
      await writeFile(newPath, serializeCard(card), "utf8");
      if (newPath !== oldPath) await unlink(oldPath);
      card.path = newPath;
      return jsonResult({ moved: summary(card), path: newPath });
    });
  },
});

const card_comment = defineTool({
  name: "card_comment",
  label: "Card Comment",
  description: "Append a comment (author + body) to a card under its Comments section.",
  promptSnippet: "Add a comment to a project board card",
  parameters: Type.Object({
    board: Type.String({ description: "Board slug" }),
    id: Type.String({ description: "Card id" }),
    author: Type.String({ description: "Comment author" }),
    body: Type.String({ description: "Comment body" }),
  }),
  async execute(_id, params) {
    const card = await findCard(params.board, params.id);
    return withFileMutationQueue(card.path, async () => {
      card.comments.push({ author: params.author, date: nowIso(), body: params.body });
      card.updated = nowIso();
      await writeFile(card.path, serializeCard(card), "utf8");
      return jsonResult({
        commented: summary(card),
        comment: card.comments[card.comments.length - 1],
      });
    });
  },
});

const card_delete = defineTool({
  name: "card_delete",
  label: "Card Delete",
  description: "Delete a card file. Requires exact board + id.",
  promptSnippet: "Delete a project board card",
  parameters: Type.Object({
    board: Type.String({ description: "Board slug (required, exact)" }),
    id: Type.String({ description: "Card id (required, exact)" }),
  }),
  async execute(_id, params) {
    const card = await findCard(params.board, params.id);
    if (card.board !== params.board) {
      throw new Error(`Card '${params.id}' is on board '${card.board}', not '${params.board}'`);
    }
    return withFileMutationQueue(card.path, async () => {
      await unlink(card.path);
      return jsonResult({ deleted: summary(card) });
    });
  },
});

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
  pi.registerTool(board_list);
  pi.registerTool(card_list);
  pi.registerTool(card_get);
  pi.registerTool(card_create);
  pi.registerTool(card_update);
  pi.registerTool(card_move);
  pi.registerTool(card_comment);
  pi.registerTool(card_delete);
}