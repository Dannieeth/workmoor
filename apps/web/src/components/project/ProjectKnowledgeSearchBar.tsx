import type {
  ProjectKnowledgeEntryKind,
  ProjectKnowledgeSearchHit,
} from "@t6tools/contracts/projectKnowledgeSearch";
import { T, useGT } from "gt-react";
import { SearchIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";

export function ProjectKnowledgeSearchBar(props: {
  readonly searching: boolean;
  readonly hits: ReadonlyArray<ProjectKnowledgeSearchHit> | null;
  readonly onSearch: (query: string) => void;
  readonly onClear: () => void;
  readonly onSelectHit: (hit: {
    readonly kind: ProjectKnowledgeEntryKind;
    readonly id: string;
    readonly name: string;
  }) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");

  const handleSubmit = () => {
    const trimmed = query.trim();
    if (trimmed.length === 0) {
      props.onClear();
      return;
    }
    props.onSearch(trimmed);
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-1.5">
        <Input
          size="sm"
          placeholder={gt`Search project memories, knowledge & artifacts...`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              handleSubmit();
            }
          }}
        />
        <Button
          size="icon-xs"
          variant="outline"
          disabled={props.searching}
          aria-label={gt`Search`}
          onClick={handleSubmit}
        >
          {props.searching ? <Spinner size="xs" /> : <SearchIcon />}
        </Button>
        {props.hits !== null ? (
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt`Clear search`}
            onClick={() => {
              setQuery("");
              props.onClear();
            }}
          >
            <XIcon />
          </Button>
        ) : null}
      </div>

      {props.hits !== null ? (
        props.hits.length === 0 ? (
          <p className="text-2xs text-muted-foreground">
            <T>No matching knowledge entries found.</T>
          </p>
        ) : (
          <div className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-muted/20 p-2">
            {props.hits.map((hit) => (
              <button
                key={`${hit.kind}:${hit.entryId}:${hit.chunkIndex}`}
                type="button"
                className="flex flex-col gap-0.5 rounded-md border border-transparent p-1.5 text-left hover:border-border/60 hover:bg-card"
                onClick={() =>
                  props.onSelectHit({
                    kind: hit.kind,
                    id: hit.entryId,
                    name: hit.name,
                  })
                }
              >
                <div className="flex items-center gap-1.5">
                  <Badge size="sm" variant="outline">
                    {hit.kind}
                  </Badge>
                  <span className="truncate text-xs font-medium text-foreground">{hit.name}</span>
                  <span className="ml-auto text-3xs text-muted-foreground">
                    @{hit.byteOffset} B
                  </span>
                </div>
                <p className="line-clamp-2 text-2xs text-muted-foreground">{hit.snippet}</p>
              </button>
            ))}
          </div>
        )
      ) : null}
    </div>
  );
}
