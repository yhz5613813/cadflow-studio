/** Keep each installed provider and its lazy resource imports in one module generation. */
import { createRequire, registerHooks } from 'node:module';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const requireHere=createRequire(import.meta.url);
type Scope={resources:string;key:string};
const modules=new Map<string,{scope:Scope;source:string}>();
const active=new Map<string,{generation:string;url:string}>();
const resourceCode=/^[\w-]+\.[cm]?[jt]s$/;

// Node's require(esm) cache ignores the query. Give resources distinct filenames
// in their original directory so new URL(..., import.meta.url) still resolves.
function registerPluginHooks() {
  registerHooks({
    resolve(specifier,context,next) {
      // Keep the entry URL intact even when a development loader wraps .ts in CommonJS.
      if (modules.has(specifier)) return {shortCircuit:true,url:specifier};
      const result=next(specifier,context);
      const parent=context.parentURL && modules.get(context.parentURL);
      if (!parent || !result.url.startsWith(parent.scope.resources)
        || !resourceCode.test(result.url.slice(parent.scope.resources.length))) return result;
      // A development require extension reads the physical file itself.
      if (context.conditions.includes('require') && requireHere.extensions['.ts']) return result;
      const url=parent.scope.resources+parent.scope.key+'-'+result.url.slice(parent.scope.resources.length);
      modules.set(url,{scope:parent.scope,source:result.url});
      return {...result,url};
    },
    load(url,context,next) {
      const info=modules.get(url);
      if (!info) return next(url,context);
      if (info.source.endsWith('.ts')) return next(info.source,{...context,format:'module-typescript'});
      if (info.source.endsWith('.js')) return next(info.source,{...context,format:'module'});
      return next(info.source,context);
    },
  });
}

/**
 * @param entry Validated provider entry under a registered reader.
 * @param version Manifest version exposed to the provider.
 * @param generation Identity of the installed entry across directory exchanges.
 * @returns The module shared by all readers of this installation.
 */
export async function importProvider(entry:string,version:string,generation:string) {
  const url=pathToFileURL(await realpath(entry));
  const previous=active.get(url.href);
  if (previous?.generation===generation) return import(previous.url);
  if (!active.size) registerPluginHooks();
  const scope={resources:new URL('./resources/',url).href,key:randomUUID()};
  if (previous) {
    // Node can serve a relative require from its filename cache before calling resolve.
    for (const file of Object.keys(requireHere.cache)) {
      const href=pathToFileURL(file).href;
      if (href.startsWith(scope.resources) && resourceCode.test(href.slice(scope.resources.length))) delete requireHere.cache[file];
    }
    for (const [key,info] of modules) if (info.scope.resources===scope.resources) modules.delete(key);
  }
  const source=url.href;
  url.searchParams.set('version',version);
  url.searchParams.set('generation',scope.key);
  active.set(source,{generation,url:url.href});
  modules.set(url.href,{scope,source});
  return import(url.href);
}
