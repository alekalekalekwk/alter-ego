import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

/** Ukuran satu stud Roblox di file yang pakai meter. */
const STUD = 0.28;
const VIEWS = { "¾": [1, 0.65, 1.25], Depan: [0, 0.12, 1], Samping: [1, 0.12, 0], Bawah: [0.5, -0.9, 0.7] } as const;

interface Info {
  size: string;
  tris: number;
  meshes: number;
  materials: number;
  pivot: string;
}

export default function Model({ src, name }: { src: string; name: string }) {
  const host = useRef<HTMLDivElement>(null);
  const api = useRef<{ view: (v: readonly number[]) => void; wire: (on: boolean) => void }>(null);
  const [info, setInfo] = useState<Info | null>(null);
  const [error, setError] = useState(false);
  const [wire, setWire] = useState(false);

  useEffect(() => {
    const el = host.current!;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    } catch {
      setError(true);
      return;
    }
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    el.append(renderer.domElement);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(32, 1, 0.01, 500);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enablePan = false;
    scene.add(new THREE.HemisphereLight("#f4f1ea", "#38424a", 2.2));
    const sun = new THREE.DirectionalLight("#fff4df", 2.4);
    sun.position.set(3, 5, 4);
    scene.add(sun);
    // Digambar cuma kalau ada yang berubah, biar nggak ngabisin baterai.
    const draw = () => renderer.render(scene, camera);
    controls.addEventListener("change", draw);
    const fit = new ResizeObserver(() => {
      const { clientWidth: w, clientHeight: h } = el;
      if (!w || !h) return;
      renderer.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      draw();
    });
    fit.observe(el);
    let root: THREE.Object3D | null = null;
    let live = true;

    new GLTFLoader().load(src, ({ scene: model }) => {
      if (!live) return;
      root = model;
      scene.add(model);
      const box = new THREE.Box3().setFromObject(model);
      const size = box.getSize(new THREE.Vector3());
      const center = box.getCenter(new THREE.Vector3());
      const radius = size.length() / 2 || 1;
      const grid = new THREE.GridHelper(Math.ceil((radius * 4) / STUD) * STUD, Math.ceil((radius * 4) / STUD), "#7d8a8e", "#4a5559");
      grid.position.y = box.min.y;
      scene.add(grid);
      const materials = new Set<THREE.Material>();
      let tris = 0;
      let meshes = 0;
      model.traverse((o) => {
        if (!(o instanceof THREE.Mesh)) return;
        meshes++;
        const g = o.geometry as THREE.BufferGeometry;
        tris += (g.index?.count ?? g.attributes.position!.count) / 3;
        for (const m of [o.material].flat()) materials.add(m);
      });
      const view = (dir: readonly number[]) => {
        controls.target.copy(center);
        const far = (radius / Math.sin((camera.fov * Math.PI) / 360)) * Math.max(1, 1 / camera.aspect) * 0.95;
        camera.position.copy(center).addScaledVector(new THREE.Vector3(...(dir as [number, number, number])).normalize(), far);
        controls.minDistance = radius * 0.6;
        controls.maxDistance = far * 4;
        controls.update();
        draw();
      };
      api.current = {
        view,
        wire: (on) => {
          for (const m of materials) (m as THREE.MeshStandardMaterial).wireframe = on;
          draw();
        },
      };
      const st = (n: number) => (n / STUD).toLocaleString("id-ID", { maximumFractionDigits: 2 });
      const off = new THREE.Vector3(center.x, box.min.y, center.z).length() / STUD;
      setInfo({
        size: `${st(size.x)} × ${st(size.y)} × ${st(size.z)} stud`, tris: Math.round(tris), meshes, materials: materials.size,
        pivot: off < 0.05 ? "tengah bawah" : `${off.toLocaleString("id-ID", { maximumFractionDigits: 2 })} stud dari tengah bawah`,
      });
      view(VIEWS["¾"]);
    }, undefined, () => live && setError(true));

    return () => {
      live = false;
      fit.disconnect();
      controls.dispose();
      root?.traverse((o) => {
        if (!(o instanceof THREE.Mesh)) return;
        o.geometry.dispose();
        for (const m of [o.material].flat()) m.dispose();
      });
      renderer.dispose();
      renderer.domElement.remove();
    };
  }, [src]);

  if (error) return <p className="empty">Model ini nggak bisa ditampilin di sini. Buka tab gambar buat lihat preview-nya.</p>;
  return (
    <figure className="model">
      <div ref={host} className="stage3d" role="img" aria-label={`Model 3D ${name}. Geser buat muter, scroll buat zoom.`} />
      <div className="views">
        {Object.entries(VIEWS).map(([label, dir]) => <button key={label} type="button" onClick={() => api.current?.view(dir)}>{label}</button>)}
        <button type="button" aria-pressed={wire} onClick={() => { setWire(!wire); api.current?.wire(!wire); }}>Wireframe</button>
      </div>
      <figcaption>{info ? `${info.size}, ${info.tris.toLocaleString("id-ID")} segitiga, ${info.meshes} mesh, ${info.materials} material, pivot ${info.pivot}. Satu kotak lantai = 1 stud.` : "Memuat model…"}</figcaption>
    </figure>
  );
}
