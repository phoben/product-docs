import type { DeckResult } from './deck.mjs';
export function inspectDeck(bytes: Buffer, restricted?: string[]): Promise<{ code: string; reference?: string }[]>;
export function reviseDeck(bytes: Buffer, originalHashes: string[][], currentTexts: string[]): Promise<DeckResult>;
