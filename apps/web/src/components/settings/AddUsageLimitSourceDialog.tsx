import { squashAtomCommandFailure } from "@t6tools/client-runtime/state/runtime";
import {
  isUsageSourceUrl,
  usageSourceId,
  type UsageSourceKind,
} from "@t6tools/client-runtime/usage-sources";
import type { EnvironmentId } from "@t6tools/contracts/baseSchemas";
import type { Sub2ApiDiscoveredAccount } from "@t6tools/contracts/providerUsageLimits";
import type { SecretReference } from "@t6tools/contracts/secretReference";
import type { UnifiedSettings, UsageLimitSourceConfig } from "@t6tools/contracts/settings";
import type { UsageLimitSourceId } from "@t6tools/contracts/usageLimitSourceId";
import { RefreshCwIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { useId, useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";
import { providerClients } from "./providerDriverMeta";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";

/** Send keys once to server secret storage; settings retain only a redaction marker. */
export function AddUsageLimitSourceDialog({
  open,
  onOpenChange,
  environmentId,
  environmentLabel,
  sources,
  kind = "cliproxy",
  editing,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly kind?: UsageSourceKind;
  readonly sources: UnifiedSettings["usageLimitSources"];
  readonly editing?:
    | {
        readonly id: UsageLimitSourceId;
        readonly source: UsageLimitSourceConfig;
      }
    | undefined;
}) {
  const gt = useGT();
  const formId = useId();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const discoverAccounts = useAtomCommand(serverEnvironment.discoverUsageLimitSourceAccounts, {
    reportFailure: false,
  });
  const activeKind = editing?.source.kind ?? kind;
  const [label, setLabel] = useState(editing?.source.label ?? "");
  const [url, setUrl] = useState(editing?.source.url ?? "");
  const secretSources = useSecretSources(environmentId);
  const [keyDraft, setKeyDraft] = useState<string | SecretReference>(
    editing?.source.managementKey ?? "",
  );
  const [keyValid, setKeyValid] = useState(true);
  const [adminKeyDraft, setAdminKeyDraft] = useState<string | SecretReference>(
    editing?.source.adminKey ?? "",
  );
  const [adminKeyValid, setAdminKeyValid] = useState(true);
  const [selectedAccountIds, setSelectedAccountIds] = useState<ReadonlyArray<string> | undefined>(
    editing?.source.selectedAccountIds,
  );
  const [discoveredAccounts, setDiscoveredAccounts] =
    useState<ReadonlyArray<Sub2ApiDiscoveredAccount> | null>(null);
  const [loadingAccounts, setLoadingAccounts] = useState(false);
  const [discoverError, setDiscoverError] = useState<string | null>(null);

  const managementKey = typeof keyDraft === "string" ? keyDraft.trim() : keyDraft;
  const adminKey = typeof adminKeyDraft === "string" ? adminKeyDraft.trim() : adminKeyDraft;
  const trimmedUrl = url.trim();
  const isHttp = activeKind === "http";
  const isSub2Api = activeKind === "sub2api";
  const canSave =
    keyValid &&
    adminKeyValid &&
    isUsageSourceUrl(activeKind, trimmedUrl) &&
    (isHttp || isSub2Api || managementKey !== "");
  const hasAdminKeyInput = typeof adminKey === "string" ? adminKey !== "" : adminKey !== undefined;
  const canDiscover =
    isSub2Api &&
    adminKeyValid &&
    isUsageSourceUrl("sub2api", trimmedUrl) &&
    (hasAdminKeyInput || editing?.source.adminKey !== undefined);

  const reset = () => {
    setLabel(editing?.source.label ?? "");
    setUrl(editing?.source.url ?? "");
    setKeyDraft(editing?.source.managementKey ?? "");
    setKeyValid(true);
    setAdminKeyDraft(editing?.source.adminKey ?? "");
    setAdminKeyValid(true);
    setSelectedAccountIds(editing?.source.selectedAccountIds);
    setDiscoveredAccounts(null);
    setDiscoverError(null);
  };

  const handleDiscoverAccounts = async () => {
    if (!canDiscover || loadingAccounts) return;
    setLoadingAccounts(true);
    setDiscoverError(null);
    const result = await discoverAccounts({
      environmentId,
      input: {
        kind: "sub2api",
        ...(editing ? { sourceId: editing.id } : {}),
        url: trimmedUrl,
        ...(hasAdminKeyInput ? { adminKey } : {}),
      },
    });
    setLoadingAccounts(false);
    if (result._tag === "Success") {
      setDiscoveredAccounts(result.value.accounts);
      setDiscoverError(result.value.error ?? null);
      if (selectedAccountIds === undefined && result.value.accounts.length > 0) {
        setSelectedAccountIds(result.value.accounts.map((account) => account.id));
      }
    } else {
      const error = squashAtomCommandFailure(result);
      setDiscoverError(error instanceof Error ? error.message : String(error));
    }
  };

  const toggleAccountSelection = (accountId: string, checked: boolean) => {
    const base =
      selectedAccountIds ??
      (discoveredAccounts ? discoveredAccounts.map((account) => account.id) : []);
    const next = checked
      ? base.includes(accountId)
        ? base
        : [...base, accountId]
      : base.filter((id) => id !== accountId);
    setSelectedAccountIds(next);
  };

  const save = () => {
    if (!canSave) return;
    const id = editing?.id ?? usageSourceId(trimmedUrl, sources, activeKind);
    updateSettings({
      usageLimitSources: {
        [id]: {
          kind: activeKind,
          ...(label.trim() ? { label: label.trim() } : {}),
          url: trimmedUrl,
          managementKey,
          ...(isSub2Api && adminKey !== "" ? { adminKey } : {}),
          ...(isSub2Api && selectedAccountIds !== undefined
            ? { selectedAccountIds: [...selectedAccountIds] }
            : {}),
          enabled: editing?.source.enabled ?? true,
        },
      },
    });
    reset();
    onOpenChange(false);
  };

  const urlPlaceholder = isSub2Api
    ? "https://sub2api.example.com"
    : isHttp
      ? "https://quota.example.com/usage.json"
      : "https://hub.example.ts.net:8318";

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {editing ? (
              isSub2Api ? (
                <T>Edit sub2api source</T>
              ) : isHttp ? (
                <T>Edit HTTP quota source</T>
              ) : (
                <T>Edit CLIProxyAPI hub</T>
              )
            ) : isSub2Api ? (
              <T>Add a sub2api source</T>
            ) : isHttp ? (
              <T>Add an HTTP quota source</T>
            ) : (
              <T>Add a CLIProxyAPI hub</T>
            )}
          </DialogTitle>
          <DialogDescription>
            {isSub2Api ? (
              <T>
                Read Claude usage from sub2api on <Var>{environmentLabel}</Var>. Use the API key for
                balance and spend, and add an Admin API key to view upstream 5h/7d pool limits.
              </T>
            ) : isHttp ? (
              <T>
                Read quotas from an endpoint on <Var>{environmentLabel}</Var>.
              </T>
            ) : (
              <T>
                Show the quota of every Codex, Claude, and Grok account the hub pools, next to the
                providers on <Var>{environmentLabel}</Var>. The key stays on that server.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            <div className="grid gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="usage-source-url">
                  {isSub2Api ? <T>sub2api URL</T> : isHttp ? <T>Endpoint URL</T> : <T>Hub URL</T>}
                </Label>
                {isSub2Api ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      setUrl("auto");
                      if (!label.trim()) setLabel("sub2api");
                    }}
                  >
                    <T>Use local Claude settings</T>
                  </Button>
                ) : null}
              </div>
              <Input
                id="usage-source-url"
                placeholder={urlPlaceholder}
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                autoFocus
              />
              {isSub2Api ? (
                <p className="text-xs text-muted-foreground">
                  <T>
                    Enter your sub2api base URL, or use <code>auto</code> to read{" "}
                    <code>ANTHROPIC_BASE_URL</code> and <code>ANTHROPIC_AUTH_TOKEN</code> from local
                    Claude Code settings.
                  </T>
                </p>
              ) : null}
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="usage-source-key">
                {isSub2Api ? (
                  <T>API key (optional)</T>
                ) : isHttp ? (
                  <T>Bearer token (optional)</T>
                ) : (
                  <T>Management key</T>
                )}
              </Label>
              <SecretSourceInput
                id="usage-source-key"
                aria-label={
                  isSub2Api
                    ? gt`API key (optional)`
                    : isHttp
                      ? gt`Bearer token (optional)`
                      : gt`Management key`
                }
                value={keyDraft}
                sources={secretSources}
                environmentId={environmentId}
                onChange={(event) => setKeyDraft(event.target.value)}
                onSecretChange={(secret) => setKeyDraft(secret ?? "")}
                onValidityChange={setKeyValid}
              />
              {isSub2Api ? (
                <p className="text-xs text-muted-foreground">
                  <T>
                    Used for <code>/v1/usage</code>. Leave blank to reuse local Claude Code
                    credentials when the URL matches.
                  </T>
                </p>
              ) : null}
            </div>
            {isSub2Api ? (
              <div className="grid gap-1.5">
                <Label htmlFor="usage-source-admin-key">
                  <T>Admin API key (optional)</T>
                </Label>
                <SecretSourceInput
                  id="usage-source-admin-key"
                  aria-label={gt`Admin API key (optional)`}
                  value={adminKeyDraft}
                  sources={secretSources}
                  environmentId={environmentId}
                  onChange={(event) => setAdminKeyDraft(event.target.value)}
                  onSecretChange={(secret) => setAdminKeyDraft(secret ?? "")}
                  onValidityChange={setAdminKeyValid}
                />
                <p className="text-xs text-muted-foreground">
                  <T>
                    Used for <code>/api/v1/admin/accounts</code> to fetch upstream Claude 5h and 7d
                    rate-limit windows (accepts <code>admin-...</code> key or Admin JWT).
                  </T>
                </p>

                <div className="mt-2 flex flex-col gap-2 rounded-lg border border-border/60 bg-muted/20 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">
                      <T>Accounts to connect</T>
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={!canDiscover || loadingAccounts}
                      onClick={() => void handleDiscoverAccounts()}
                    >
                      {loadingAccounts ? (
                        <Spinner size="xs" />
                      ) : (
                        <RefreshCwIcon className="size-3" aria-hidden />
                      )}
                      <T>Load accounts</T>
                    </Button>
                  </div>

                  {discoverError ? (
                    <p className="text-xs text-destructive">{discoverError}</p>
                  ) : null}

                  {discoveredAccounts !== null ? (
                    discoveredAccounts.length === 0 ? (
                      <p className="text-xs text-muted-foreground">
                        <T>No active supported accounts found on this sub2api server.</T>
                      </p>
                    ) : (
                      <div className="flex flex-col gap-2">
                        <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground">
                          <span>
                            <T>Check the accounts that belong to you:</T>
                          </span>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              className="cursor-pointer hover:text-foreground"
                              onClick={() =>
                                setSelectedAccountIds(discoveredAccounts.map((a) => a.id))
                              }
                            >
                              <T>Select all</T>
                            </button>
                            <button
                              type="button"
                              className="cursor-pointer hover:text-foreground"
                              onClick={() => setSelectedAccountIds([])}
                            >
                              <T>Clear</T>
                            </button>
                          </div>
                        </div>
                        <div className="flex max-h-44 flex-col gap-1.5 overflow-y-auto pr-1">
                          {discoveredAccounts.map((account) => {
                            const checked =
                              selectedAccountIds === undefined
                                ? true
                                : selectedAccountIds.includes(account.id);
                            const driverLabel =
                              providerClients.get(account.driver)?.label ?? String(account.driver);
                            return (
                              <label
                                key={account.id}
                                className="flex cursor-pointer items-center justify-between gap-2 rounded-md border border-border/50 bg-background px-2.5 py-1.5 text-xs hover:bg-muted/40"
                              >
                                <span className="flex min-w-0 items-center gap-2">
                                  <Checkbox
                                    checked={checked}
                                    onCheckedChange={(next) =>
                                      toggleAccountSelection(account.id, next === true)
                                    }
                                  />
                                  <span className="truncate font-medium text-foreground">
                                    {account.name}
                                  </span>
                                  {account.email && account.email !== account.name ? (
                                    <span className="truncate text-2xs text-muted-foreground">
                                      {account.email}
                                    </span>
                                  ) : null}
                                </span>
                                <span className="flex shrink-0 items-center gap-1">
                                  <Badge size="sm" variant="secondary">
                                    {driverLabel}
                                  </Badge>
                                  {account.plan ? (
                                    <Badge size="sm" variant="outline">
                                      {account.plan}
                                    </Badge>
                                  ) : null}
                                </span>
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    )
                  ) : selectedAccountIds !== undefined ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-2xs text-muted-foreground">
                        <T>Selected:</T>
                      </span>
                      {selectedAccountIds.length === 0 ? (
                        <span className="text-2xs text-muted-foreground">
                          <T>None (upstream pool disabled)</T>
                        </span>
                      ) : (
                        selectedAccountIds.map((accountId) => (
                          <Badge key={accountId} size="sm" variant="secondary">
                            {accountId}
                          </Badge>
                        ))
                      )}
                    </div>
                  ) : (
                    <p className="text-2xs text-muted-foreground">
                      <T>
                        Click Load accounts to choose which upstream accounts belong to you. Only
                        checked accounts will be polled and shown.
                      </T>
                    </p>
                  )}
                </div>
              </div>
            ) : null}
            <div className="grid gap-1.5">
              <Label htmlFor="usage-source-label">
                <T>Label (optional)</T>
              </Label>
              <Input
                id="usage-source-label"
                placeholder={
                  isSub2Api
                    ? gt`Defaults to the sub2api host name`
                    : gt`Defaults to the hub's host name`
                }
                value={label}
                onChange={(event) => setLabel(event.target.value)}
              />
            </div>
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button
            variant="outline"
            onClick={() => {
              reset();
              onOpenChange(false);
            }}
          >
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} disabled={!canSave}>
            {editing ? (
              <T>Save</T>
            ) : isSub2Api ? (
              <T>Add sub2api</T>
            ) : isHttp ? (
              <T>Add source</T>
            ) : (
              <T>Add hub</T>
            )}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
