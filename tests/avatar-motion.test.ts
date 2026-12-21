import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import { type VRM, VRMLoaderPlugin, VRMUtils } from "@pixiv/three-vrm";
import { MathUtils, Texture } from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { type AvatarInput, createAvatarMotion } from "../src/lib/avatar-motion.ts";

// Exercise the actual rig, eye range maps and colliders without a WebGL context or image decoder.
async function loadAvatar(t: TestContext) {
  const loader = new GLTFLoader();
  loader.register(() => ({ name: "test_textures", loadTexture: async () => new Texture() }));
  loader.register((parser) => new VRMLoaderPlugin(parser));
  const file = await readFile(new URL("../public/models/avatar.vrm", import.meta.url));
  const gltf = await loader.parseAsync(file.buffer.slice(file.byteOffset, file.byteOffset + file.length), "");
  const vrm: VRM = gltf.userData.vrm;
  t.after(() => VRMUtils.deepDispose(vrm.scene));
  VRMUtils.rotateVRM0(vrm);
  VRMUtils.combineSkeletons(vrm.scene);
  const move = createAvatarMotion(vrm, () => 0.25);
  const head = vrm.humanoid.getNormalizedBoneNode("head");
  const neck = vrm.humanoid.getNormalizedBoneNode("neck");
  const left = vrm.humanoid.getNormalizedBoneNode("leftEye");
  const right = vrm.humanoid.getNormalizedBoneNode("rightEye");
  assert.ok(head && neck && left && right && vrm.springBoneManager);
  const joints = [...vrm.springBoneManager.joints];
  const input: AvatarInput = { thinking: false, level: 0 };
  const advance = (frames: number, reduced = false) => {
    for (let i = 0; i < frames; i++) move(1 / 30, input, reduced);
  };
  const nod = () => MathUtils.radToDeg(head.rotation.x + neck.rotation.x);
  const tilt = () => MathUtils.radToDeg(head.rotation.z + neck.rotation.z);
  return { vrm, input, move, advance, nod, tilt, joints, left, right };
}

test("a fragmented acknowledgment produces one small nod and the hair follows and settles", async (t) => {
  const { advance, input, nod, joints } = await loadAvatar(t);
  assert.ok(joints.length > 0 && joints.every((joint) => joint.bone.name.includes("Hair")));
  advance(30);
  const rest = joints.map(({ bone }) => bone.quaternion.clone());
  const moving = () => joints.some(({ bone }, i) => bone.quaternion.angleTo(rest[i]) > 0.01);
  input.caption = { id: "ack", text: "なる", start: 50, end: 180 };
  advance(5);
  assert.equal(nod(), 0);
  input.caption = { ...input.caption, text: "なるほど", end: 380 };
  advance(9);
  assert.ok(nod() > 3.5 && nod() <= 4);
  assert.ok(moving());
  advance(11);
  assert.equal(nod(), 0);
  assert.ok(moving());
  advance(24);
  assert.equal(moving(), false);
  input.caption = { ...input.caption, text: "なるほど。", end: 400 };
  advance(9);
  assert.equal(nod(), 0);
});

test("brief word prefixes and stale captions never trigger a nod", async (t) => {
  const { input, advance, move, nod } = await loadAvatar(t);
  input.caption = { id: "prefix", text: "はい", start: 0, end: 90 };
  advance(1);
  input.caption = { ...input.caption, text: "はいしゃ", end: 310 };
  advance(9);
  assert.equal(nod(), 0);
  input.caption = { id: "hidden", text: "うん", start: 2000, end: 2200 };
  move(0, input, false);
  advance(9);
  assert.equal(nod(), 0);
  input.caption = { id: "new", text: "Mm-hmm.", start: 4000, end: 4300 };
  advance(9);
  assert.ok(nod() > 3.5);
  move(1 / 30, undefined, false);
  assert.equal(nod(), 0);
});

test("the head tilts only for sustained thinking and returns as speech begins", async (t) => {
  const { advance, input, tilt, left, right } = await loadAvatar(t);
  input.thinking = true;
  advance(8);
  assert.equal(tilt(), 0);
  advance(32);
  assert.ok(tilt() < -4 && tilt() >= -4.5);
  assert.ok(left.rotation.y < 0 && right.rotation.y < 0);
  input.level = 0.35;
  advance(24);
  assert.ok(Math.abs(tilt()) < 0.03);
  input.level = 0;
  input.thinking = false;
  advance(60);
  assert.ok(Math.abs(tilt()) < 0.001);
});

test("slow frames do not extend speech gestures or destabilize hair physics", async (t) => {
  const { move, input, nod, vrm } = await loadAvatar(t);
  assert.ok(vrm.springBoneManager);
  const spring = t.mock.method(vrm.springBoneManager, "update");
  input.caption = { id: "slow", text: "うん", start: 0, end: 150 };
  move(0.3, input, false);
  assert.ok(nod() > 3.5);
  move(0.4, input, false);
  assert.equal(nod(), 0);
  assert.deepEqual(
    spring.mock.calls.map((call) => call.arguments[0]),
    [0.05, 0.05],
  );
});

test("eyes glance together and refocus; reduced motion resets all secondary motion, preserving expressions", async (t) => {
  const { advance, input, left, right, joints, tilt, nod, vrm } = await loadAvatar(t);
  const rest = joints.map(({ bone }) => bone.quaternion.clone());
  advance(50);
  assert.ok(left.rotation.y < -0.005 && right.rotation.y < -0.005);
  assert.ok(left.rotation.x < 0 && right.rotation.x < 0);
  advance(20);
  assert.ok(Math.abs(left.rotation.y) < 0.001 && Math.abs(right.rotation.y) < 0.001);
  input.thinking = true;
  advance(30);
  vrm.expressionManager?.setValue("aa", 0.4);
  vrm.expressionManager?.setValue("blink", 0.6);
  input.caption = { id: "quiet", text: "はい", start: 0, end: 150 };
  advance(10, true);
  assert.equal(tilt(), 0);
  assert.equal(nod(), 0);
  for (const eye of [left, right]) {
    assert.equal(Math.abs(eye.rotation.y), 0);
    assert.equal(Math.abs(eye.rotation.x), 0);
  }
  assert.ok(joints.every(({ bone }, i) => bone.quaternion.equals(rest[i])));
  assert.equal(vrm.expressionManager?.getValue("aa"), 0.4);
  assert.equal(vrm.expressionManager?.getValue("blink"), 0.6);
  advance(9);
  assert.equal(nod(), 0);
});
