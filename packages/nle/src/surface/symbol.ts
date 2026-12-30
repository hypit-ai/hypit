import { assertComponentId, type ComponentId } from "../implementation.js";

export function assertContributionOwner(owner: ComponentId, components: readonly ComponentId[], label: string): void {
  assertComponentId(owner, `${label} component`);
  for (const component of components) {
    assertComponentId(component, `${label} component`);
    if (component !== owner) {
      throw new Error(`${label} for ${component} is not owned by component ${owner}.`);
    }
  }
}
