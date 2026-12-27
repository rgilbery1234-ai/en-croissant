import a from "../../../src-tauri/data/a.tsv?raw";
import b from "../../../src-tauri/data/b.tsv?raw";
import c from "../../../src-tauri/data/c.tsv?raw";
import d from "../../../src-tauri/data/d.tsv?raw";
import e from "../../../src-tauri/data/e.tsv?raw";
import { readOpenings } from "./catalog";

export const openings = readOpenings([a, b, c, d, e]);
