import type { ConnectionCatalogEntry } from "./catalog.ts";
import { BearerConnectionTarget, type ConnectionTarget, PrimaryConnectionTarget } from "./model.ts";

function targetWithLabel(target: ConnectionTarget, label: string): ConnectionTarget {
  switch (target._tag) {
    case "PrimaryConnectionTarget":
      return new PrimaryConnectionTarget({ ...target, label });
    case "BearerConnectionTarget":
      return new BearerConnectionTarget({ ...target, label });
  }
}

/** An environment shows the name its server reports. */
export function entryWithLabel(
  entry: ConnectionCatalogEntry,
  label: string,
): ConnectionCatalogEntry {
  return entry.target.label === label
    ? entry
    : { ...entry, target: targetWithLabel(entry.target, label) };
}
