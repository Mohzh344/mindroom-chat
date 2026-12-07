import { loadBoundedRoomStorage } from '../lib/boundedRoomStorage';
import { isRecord } from '../lib/isRecord';
import { modelCatalogStorageKey } from '../preferences/accountStorageKeys';
import { parseStoredModelRuntime, type ModelRuntime } from '../matrix/runtimeDeviceTrust';
import { parseModelCatalogPayload, type ModelCatalogResponse } from './modelProtocol';

/** Display data only. A thread's own verified answer supplies the runtime for commands. */
export type RoomCatalog = {
  runtime: ModelRuntime;
  models: ModelCatalogResponse['models'];
  agentUserIds: string[];
  supportsRootModel?: true;
  inherited: ModelCatalogResponse['selection']['inherited'];
};

const parseRoomCatalog = (value: unknown): RoomCatalog | undefined => {
  if (!isRecord(value)) return undefined;
  const runtime = parseStoredModelRuntime(value.runtime);
  if (!runtime) return undefined;
  const payload = parseModelCatalogPayload(value.agentUserIds, value.models, {
    override: null,
    inherited: value.inherited,
  });
  if (!payload) return undefined;
  return {
    runtime,
    models: payload.models,
    agentUserIds: payload.agent_user_ids,
    ...(value.supportsRootModel === true && { supportsRootModel: true }),
    inherited: payload.selection.inherited,
  };
};

/** Display seeds are account-scoped and never carry a trust decision. */
export const loadRoomCatalogs = (userId: string | null) =>
  loadBoundedRoomStorage(
    userId ? modelCatalogStorageKey(userId) : undefined,
    parseRoomCatalog,
    ({ runtime }) => runtime.id
  );
