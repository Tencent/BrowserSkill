// Prototype: bundled from the workspace's transitive copy until it becomes a direct dependency.
declare module "dom-accessibility-api" {
  export function computeAccessibleName(
    root: Element,
    options?: { computedStyleSupportsPseudoElements?: boolean },
  ): string;
  export function computeAccessibleDescription(root: Element): string;
}
