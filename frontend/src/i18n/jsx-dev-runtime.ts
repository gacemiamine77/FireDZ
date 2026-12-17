/** Version « développement » de l'environnement JSX traduit (voir jsx-runtime.ts). */
import * as R from 'react/jsx-dev-runtime';
import { translateProps } from './jsx-runtime';

export const Fragment = R.Fragment;
export function jsxDEV(type: any, props: any, key: any, isStatic: boolean, source: any, self: any) {
  return R.jsxDEV(type, translateProps(type, props), key, isStatic, source, self);
}
