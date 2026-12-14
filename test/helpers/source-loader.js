// Test-only ESM loader: preserve source URLs and resolve the shared modules flattened by the build.
const redirects = new Map();
const shared = new Map(
  ['HomeKitDevice', 'HomeKitHistory', 'fetchWrapper'].map((name) => [
    new URL('../../src/' + name + '.js', import.meta.url).href,
    new URL('../../src/' + name + '/' + name + '.js', import.meta.url).href,
  ]),
);

export function initialize(options) {
  if (options.replacements.length > 0) {
    redirects.set(options.target, new Map(options.replacements));
  }
}

export function resolve(specifier, context, nextResolve) {
  specifier = redirects.get(context.parentURL)?.get(specifier) ?? specifier;
  let resolved =
    specifier.startsWith('.') === true && context.parentURL?.startsWith('file:') === true
      ? new URL(specifier, context.parentURL).href
      : specifier;
  return nextResolve(shared.get(resolved) ?? specifier, context);
}
