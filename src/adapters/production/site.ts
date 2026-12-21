import { renderSite, siteFileAllowed } from '../../../renderers/manual-site/site.mjs';
import type { Maker } from './types.ts';

export const siteMaker: Maker = {
  format: 'site',
  version: '1',
  allow: siteFileAllowed,
  render: renderSite,
};
