import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { T6_PROJECT_FILE_NAME, type T6ProjectFile } from "@t6tools/contracts/t6ProjectFile";
import { T6ProjectFileFromJson } from "@t6tools/shared/t6ProjectFile";

const decodeT6ProjectFileJson = Schema.decodeEffect(T6ProjectFileFromJson);

export class T6ProjectFileLoadError extends Schema.TaggedError<T6ProjectFileLoadError>()(
  "T6ProjectFileLoadError",
  {
    operation: Schema.Literals(["read", "decode"]),
    workspaceRoot: Schema.String,
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} ${T6_PROJECT_FILE_NAME} at ${this.filePath}.`;
  }
}

export class T6ProjectFileLoader extends Context.Service<
  T6ProjectFileLoader,
  {
    /** Never fails; missing/unreadable/invalid files return none, with warnings for invalid files. */
    readonly load: (workspaceRoot: string) => Effect.Effect<Option.Option<T6ProjectFile>>;
  }
>()("t6/project/T6ProjectFileLoader") {}

const logT6ProjectFileLoadError = (error: T6ProjectFileLoadError) =>
  Effect.logWarning(error).pipe(
    Effect.annotateLogs({
      operation: error.operation,
      workspaceRoot: error.workspaceRoot,
      filePath: error.filePath,
      errorTag: error._tag,
    }),
  );

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const load: T6ProjectFileLoader["Service"]["load"] = Effect.fn("T6ProjectFileLoader.load")(
    function* (workspaceRoot) {
      const filePath = path.join(workspaceRoot, T6_PROJECT_FILE_NAME);
      const raw = yield* fileSystem.readFileString(filePath).pipe(
        Effect.asSome,
        Effect.catchTags({
          PlatformError: (error) =>
            error.reason._tag === "NotFound"
              ? Effect.succeed(Option.none<string>())
              : logT6ProjectFileLoadError(
                  new T6ProjectFileLoadError({
                    operation: "read",
                    workspaceRoot,
                    filePath,
                    cause: error,
                  }),
                ).pipe(Effect.as(Option.none<string>())),
        }),
      );
      if (Option.isNone(raw)) {
        return Option.none<T6ProjectFile>();
      }
      return yield* decodeT6ProjectFileJson(raw.value).pipe(
        Effect.asSome,
        Effect.catchTags({
          SchemaError: (error) =>
            logT6ProjectFileLoadError(
              new T6ProjectFileLoadError({
                operation: "decode",
                workspaceRoot,
                filePath,
                cause: error,
              }),
            ).pipe(Effect.as(Option.none<T6ProjectFile>())),
        }),
      );
    },
  );

  return T6ProjectFileLoader.of({ load });
});

export const layer = Layer.effect(T6ProjectFileLoader, make);
