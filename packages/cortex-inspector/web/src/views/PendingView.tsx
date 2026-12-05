import { Empty } from '../components/common/primitives';

/** Placeholder for views built after the first review (docs/inspector/build-plan.md, M2). */
export function PendingView({ name }: { name: string }) {
  return <Empty title={`${name.toLowerCase()} · next`}>This view is designed in docs/inspector/product-design.md and lands after the shell, Story and call inspector are reviewed.</Empty>;
}
