import type { ModelSelection } from "@t6tools/contracts/modelSelection";
import type { ServerProvider } from "@t6tools/contracts/server";
import type { UnifiedSettings } from "@t6tools/contracts/settings";
import { createModelSelection, pickModelSelection } from "@t6tools/shared/model";
import { useGT, useMessages } from "gt-react";
import type { ComponentProps } from "react";

import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { resolveModelPickerSelectedModel } from "../chat/ModelPickerContent";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { savedModelProviderNote } from "./ProjectDefaultsSettings.logic";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME, SettingResetButton } from "./settingsLayout";

type PickerProps = Pick<
  ComponentProps<typeof ProviderModelPicker>,
  | "environmentId"
  | "instanceEntries"
  | "triggerAriaLabel"
  | "getModelDisabledReason"
  | "onOpenProviderSetup"
  | "disabled"
>;

export function ModelSelectionControl({
  selection,
  settings,
  providers,
  placeholder,
  onChange,
  onClear,
  ...picker
}: PickerProps & {
  selection: ModelSelection | null;
  settings: UnifiedSettings;
  providers: ReadonlyArray<ServerProvider>;
  placeholder?: string;
  onChange: (selection: ModelSelection) => void;
  onClear?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const entries = picker.instanceEntries;
  const active = entries.find((entry) => entry.instanceId === selection?.instanceId);
  const instanceId =
    selection?.instanceId ??
    entries.find((entry) => entry.enabled && entry.isAvailable)?.instanceId ??
    entries[0]?.instanceId;
  if (!instanceId)
    return (
      <span className="text-sm text-muted-foreground">
        {placeholder ?? gt`No providers available`}
      </span>
    );

  const options = getCustomModelOptionsByInstance(
    settings,
    providers,
    selection?.instanceId,
    selection?.model,
  );
  const note = selection ? savedModelProviderNote(entries, providers, selection, m) : null;
  const model =
    selection &&
    resolveModelPickerSelectedModel({
      driverKind: active?.driverKind,
      model: selection.model,
      options: options.get(instanceId) ?? [],
    });
  const unavailable = selection && (!model || model.isUnavailable);
  const label = !selection
    ? placeholder
    : unavailable
      ? gt`${{ model: selection.model }} (Unavailable)`
      : undefined;
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
      {note && onClear ? <span className="text-xs text-muted-foreground">{note}</span> : null}
      <ProviderModelPicker
        {...picker}
        activeInstanceId={instanceId}
        model={selection?.model ?? ""}
        lockedProvider={null}
        modelOptionsByInstance={options}
        triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
        {...(label ? { triggerLabel: label } : {})}
        onInstanceModelChange={(id, slug) => onChange(pickModelSelection(selection, id, slug))}
      />
      {selection &&
      active &&
      !note &&
      !unavailable &&
      !picker.getModelDisabledReason?.(instanceId, selection.model) ? (
        <TraitsPicker
          provider={active.driverKind}
          models={active.models}
          model={selection.model}
          modelOptions={selection.options ?? []}
          disabled={picker.disabled ?? false}
          closeOnClick={false}
          allowPromptInjectedEffort={false}
          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
          onModelOptionsChange={(next) =>
            onChange(createModelSelection(instanceId, selection.model, next))
          }
        />
      ) : null}
      {selection && onClear && placeholder ? (
        <SettingResetButton
          ariaLabel={placeholder}
          tooltip={placeholder}
          disabled={picker.disabled ?? false}
          onClick={onClear}
        />
      ) : null}
    </div>
  );
}
