import type { SupabaseRepository } from "../persistence/SupabaseRepository";

/*
 * One-off repair (2026-12-13): the server was redeployed during LIVEs, at about 16:12 and twice
 * between 23:18 and 23:27 UTC, and each running LIVE was cut into several history entries.
 * Each pair below is [earlier part, later part] of the same LIVE, oldest first; the later part is
 * merged into the first entry of its chain. Safe to run again: a part already merged is skipped.
 * Since then, a LIVE seen again in the same TikTok room continues its entry (NovusRuntime.resumable).
 */
const CUT_PARTS: [string, string][] = [
  ["ses_mxm1iigo_a86ae9", "ses_mxm1mbk7_c691b7"],
  ["ses_mxlz8yy1_c2bffd", "ses_mxm1mjvk_a2015c"],
  ["ses_mxm1h68a_a30473", "ses_mxm1mo8l_3d963d"],
  ["ses_mxly7oc3_b237b8", "ses_mxm1mr7t_e173c4"],
  ["ses_mxmd1sqk_b985fd", "ses_mxmgvp78_d49b7a"],
  ["ses_mxmf26iu_ff9af7", "ses_mxmgw67w_3ff743"],
  ["ses_mxm8kn6b_2a2e28", "ses_mxmgw9mb_4dcf91"],
  ["ses_mxmfja8v_0da93b", "ses_mxmgwd2x_8070cc"],
  ["ses_mxmevnds_6f8711", "ses_mxmgwfg3_e8c253"],
  ["ses_mxmaf2ly_36784f", "ses_mxmgx40j_004bf7"],
  ["ses_mxmglkh8_cbff37", "ses_mxmh07f7_6c162e"],
  ["ses_mxmd1wiv_f7ca10", "ses_mxmh0jku_beb257"],
  ["ses_mxmgwfg3_e8c253", "ses_mxmh1sfk_26b33b"],
  ["ses_mxmgwd2x_8070cc", "ses_mxmh1vkk_cfdd4b"],
  ["ses_mxmgvp78_d49b7a", "ses_mxmh3wz8_36d6d7"],
  ["ses_mxmgw67w_3ff743", "ses_mxmh4gww_be6770"],
  ["ses_mxmh1vkk_cfdd4b", "ses_mxmh4jlw_ec4f4f"],
  ["ses_mxmgw9mb_4dcf91", "ses_mxmh4l0h_88f155"],
  ["ses_mxmh1sfk_26b33b", "ses_mxmh4o3b_1f2728"],
  ["ses_mxmh0jku_beb257", "ses_mxmh4s3k_8067ec"],
  ["ses_mxmh07f7_6c162e", "ses_mxmh4u32_bb9143"],
  ["ses_mxmgx40j_004bf7", "ses_mxmh4uyt_f0d4a4"],
];

export async function stitchCutLives(repo: SupabaseRepository, log: (m: string) => void = console.log): Promise<void> {
  const rootOf = new Map<string, string>();
  const root = (id: string) => {
    let r = id;
    while (rootOf.has(r)) r = rootOf.get(r)!;
    return r;
  };
  let merged = 0;
  for (const [earlier, later] of CUT_PARTS) {
    const into = root(earlier);
    rootOf.set(later, into);
    try {
      if (!(await repo.sessionExists(later))) continue;
      await repo.mergeSessions(into, later);
      merged += 1;
    } catch (e) {
      log(`[novus] stitching ${later} into ${into} failed: ${e instanceof Error ? e.message : e}`);
    }
  }
  if (merged) log(`[novus] ${merged} cut LIVE parts merged into their first history entry`);
}
