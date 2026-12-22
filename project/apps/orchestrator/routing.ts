import { z } from "zod";
const route = z.object({
  id: z.string().min(1),
  available: z.boolean(),
  approved: z.boolean(),
  billing: z.enum(["free", "paid", "unknown"]),
});
export function firstFreeRoute(input: unknown) {
  const routes = z.array(route).parse(input);
  return (
    routes.find((r) => r.available && r.approved && r.billing === "free")?.id ??
    null
  );
}
