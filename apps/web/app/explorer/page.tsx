import { TransactionExplorer } from "../../src/explorer";

export default async function ExplorerPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string | string[] }>;
}) {
  const { q } = await searchParams;
  const search = typeof q === "string" ? q.trim() : "";
  return <TransactionExplorer key={search} search={search} />;
}
