import { Prisma, type ProviderPrice } from '@prisma/client';

export const scopes = (collectionId?: string) =>
  collectionId ? ['global', collectionId] : ['global'];
const warningThresholds = (() => {
  const raw = process.env.AKA_BUDGET_WARNING_PERCENTAGES;
  if (!raw) return [50, 80, 100];
  const values = raw.split(',').map(Number);
  if (
    values.length > 10 ||
    values.some((value) => !Number.isInteger(value) || value < 1 || value > 100)
  )
    return [50, 80, 100];
  return [...new Set(values)].sort((a, b) => a - b);
})();
const Money = Prisma.Decimal.clone({ precision: 48 });
const million = new Money(1_000_000);

export function estimate(price: ProviderPrice, input: number, output: number) {
  return new Money(price.inputPerMillion)
    .mul(input)
    .add(new Money(price.outputPerMillion).mul(output))
    .div(million)
    .add(price.requestFee)
    .toDecimalPlaces(12, Prisma.Decimal.ROUND_UP);
}

export function utcWindow(now: Date, period: string) {
  return new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      period === 'month' ? 1 : now.getUTCDate(),
    ),
  );
}

export function reportedUsage(provider: string, value: unknown) {
  const object = (item: unknown): Record<string, unknown> =>
    item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
  const root = object(value);
  const usage = object(
    provider === 'groq'
      ? root.usage
      : provider === 'gemini'
        ? root.usageMetadata
        : null,
  );
  const valid = (n: unknown) =>
    typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 2_147_483_647
      ? n
      : undefined;
  return provider === 'groq'
    ? {
        inputTokens: valid(usage.prompt_tokens),
        outputTokens: valid(usage.completion_tokens),
        totalTokens: valid(usage.total_tokens),
        cachedTokens: valid(object(usage.prompt_tokens_details).cached_tokens),
        reasoningTokens: valid(
          object(usage.completion_tokens_details).reasoning_tokens,
        ),
      }
    : {
        inputTokens: valid(usage.promptTokenCount),
        outputTokens: valid(usage.candidatesTokenCount),
        totalTokens: valid(usage.totalTokenCount),
        cachedTokens: valid(usage.cachedContentTokenCount),
        reasoningTokens: valid(usage.thoughtsTokenCount),
      };
}

export function providerModel(provider: string, url: string, body: string) {
  const candidate =
    provider === 'gemini'
      ? new URL(url).pathname.match(/\/models\/([^:]+):/)?.[1]
      : provider === 'groq'
        ? (JSON.parse(body) as { model?: unknown }).model
        : undefined;
  return typeof candidate === 'string' &&
    /^[a-zA-Z0-9_.\/-]{1,128}$/.test(candidate)
    ? candidate
    : undefined;
}

export async function budgetReservation(
  tx: Prisma.TransactionClient,
  request: {
    collectionId?: string;
    provider: string;
    kind: string;
    model?: string;
    outputLimit?: number;
  },
  now: Date,
) {
  const policies = await tx.monetaryPolicy.findMany({
    where: { scope: { in: scopes(request.collectionId) } },
  });
  const price = request.model
    ? await tx.providerPrice.findFirst({
        where: {
          model: request.model,
          provider: request.provider,
          effectiveAt: { lte: now },
          verifiedAt: { lte: now },
        },
        orderBy: { effectiveAt: 'desc' },
      })
    : null;
  // The pricing contract covers Groq chat only, with an operator-verified hard
  // request ceiling, uniform rates and all known per-request fees included.
  const supported =
    price &&
    request.kind === 'inference' &&
    request.provider === 'groq' &&
    Number.isInteger(request.outputLimit) &&
    request.outputLimit! > 0 &&
    request.outputLimit! <= price.outputLimit;
  if (!supported) return policies.length ? null : {};
  const reservedCost = estimate(price, price.inputLimit, price.outputLimit);
  let collectionWarning = false;
  for (const policy of policies) {
    const startsAt = utcWindow(now, policy.period);
    const [ledger] = await tx.$queryRaw<
      { sum: Prisma.Decimal; unknown: bigint }[]
    >`
      SELECT COALESCE(sum(COALESCE("estimatedCost","reservedCost")),0) AS sum,
        count(*) FILTER (WHERE "reservedCost" IS NULL)::bigint AS unknown
      FROM security_reservations WHERE "createdAt">=${startsAt} AND status <> 'released'
      AND (${policy.scope}='global' OR "collectionId"::text=${policy.scope})`;
    const used = new Money(ledger.sum).add(reservedCost);
    if (ledger.unknown > 0n || used.gt(policy.limit)) return null;
    for (const threshold of warningThresholds) {
      if (used.mul(100).gte(policy.limit.mul(threshold))) {
        const inserted = await tx.monetaryWarning.createMany({
          data: {
            scope: policy.scope,
            period: policy.period,
            startsAt,
            threshold,
          },
          skipDuplicates: true,
        });
        if (policy.scope === request.collectionId && inserted.count)
          collectionWarning = true;
      }
    }
  }
  return { priceId: price.id, reservedCost, collectionWarning };
}
