import { smallFragments } from "./mesh-fragments-math.js?v=fragments-v2";
self.onmessage = ({ data }) => {
  try {
    const result = smallFragments(data.positions, data.indices);
    self.postMessage(result, [result.triangles.buffer, result.centers.buffer, result.faceIds.buffer]);
  } catch (error) { self.postMessage({ error: error.message }); }
};
