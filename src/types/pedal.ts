import type { ModelPriorities } from './account';

export type PedalTargetModel = 'gemini' | 'claude';

export interface PedalModeState {
    active: boolean;
    targetModel: PedalTargetModel | null;
    targetAccountIds: string[];
    originalPriorities: Record<string, number>;
    originalModelPriorities?: Record<string, ModelPriorities>;
    snapshotDisabledIds: string[];
    temporarilyDisabledIds: string[];
}
