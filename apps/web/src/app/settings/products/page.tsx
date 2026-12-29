import { redirect } from "next/navigation";

export default async function ProductSettingsPage({
  searchParams
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const range = new URLSearchParams();
  for (const key of ["from", "to"]) {
    const value = params[key];
    if (typeof value === "string") range.set(key, value);
  }
  redirect(range.size ? `/mappings?${range}` : "/mappings");
}
