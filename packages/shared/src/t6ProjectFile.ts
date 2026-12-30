import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { T6ProjectFile } from "@t6tools/contracts/t6ProjectFile";

import { fromLenientJson } from "./schemaJson.ts";

export const T6ProjectFileFromJson = fromLenientJson(T6ProjectFile);

const decodeT6ProjectFile = Schema.decodeExit(T6ProjectFileFromJson);

export function parseT6ProjectFile(contents: string): T6ProjectFile | null {
  const decoded = decodeT6ProjectFile(contents);
  return Exit.isSuccess(decoded) ? decoded.value : null;
}
