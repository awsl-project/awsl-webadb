import { loadOrCreateNodeState } from "../server/app-cache";
import { generateEcdhKeypair, randomId } from "../shared/mesh/crypto";

export async function cliMeshIdentity(networkId: string) {
  const keypair = await loadOrCreateNodeState(`cli-key:${networkId}`, generateEcdhKeypair);
  return { clientId: `cli-session-${randomId()}`, keypair };
}
