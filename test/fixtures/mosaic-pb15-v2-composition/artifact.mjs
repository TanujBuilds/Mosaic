import {readFile,realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {buildNativeCheckArtifact} from '../../../scripts/build-native-check-artifact.mjs';
import {NATIVE_NODE_RELEASES} from '../../../src/project/check-backends/native-node-releases.mjs';
// The pinned release this fork-only build reports, so the fixture follows runtime bumps.
const releaseOf=node=>NATIVE_NODE_RELEASES[execFileSync(node,['-p','process.versions.node'],{encoding:'utf8',timeout:5000}).trim()];
export const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
export async function buildFixtureArtifact(root,{builtNode=process.env.MOSAIC_NATIVE_TEST_NODE}={}){
 if(!builtNode)throw Error('MOSAIC_NATIVE_TEST_NODE must explicitly name the independently verified fork-only Node');
 builtNode=await realpath(builtNode);
 const license=await realpath(process.env.MOSAIC_NATIVE_TEST_LICENSE??path.resolve(process.env.MOSAIC_NATIVE_TEST_NODE??builtNode,'../../../LICENSE'));
 const artifact=await buildNativeCheckArtifact({builtNode,builtNodeSha256:hash(await readFile(builtNode)),nodeLicense:license,nodeSource:{version:releaseOf(builtNode).version,url:releaseOf(builtNode).sourceUrl,sha256:releaseOf(builtNode).sourceSha256},nodePatch:{sha256:releaseOf(builtNode).patchSha256,description:'Disable the Apple posix_spawn branch before file actions; use the existing libuv fork path.'},outputDir:path.join(root,'native-artifact')});
 return {...artifact,config:{schema:1,artifactManifestPath:artifact.manifestPath,artifactManifestSha256:artifact.fingerprint},policy:{version:1,backend:'darwin-seatbelt',backendRevision:2,runtimeFingerprint:artifact.fingerprint}};
}
