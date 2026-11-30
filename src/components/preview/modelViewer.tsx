// 3D model viewer: OBJ, STL, PLY, glTF / GLB and FBX, drawn with three.js
// on an expo-gl surface.
//
// The model is centred and sized to fit, lit from the front (the light follows
// the camera, so the side you look at is never dark).
//   drag        rotate around it
//   pinch       zoom
//   double-tap  back to the starting view
//
// What a phone can't do here (no browser image decoder in React Native):
// image textures. Models show their material colours (or a neutral grey)
// instead. glTF files that keep their data in separate .bin / image files
// can't be shown either: only the one file is downloaded; GLB works.
//
// Frames are only drawn when something changes, so a model sitting on screen
// costs no battery.

import { File } from "expo-file-system";
import { type ExpoWebGLRenderingContext, GLView } from "expo-gl";
import { useEffect, useRef } from "react";
import { StyleSheet, View } from "react-native";
import {
    GestureDetector,
    usePanGesture,
    usePinchGesture,
    useSimultaneousGestures,
    useTapGesture,
} from "react-native-gesture-handler";
import * as THREE from "three";
import { FBXLoader } from "three/addons/loaders/FBXLoader.js";
import { GLTFLoader, type GLTFLoaderPlugin } from "three/addons/loaders/GLTFLoader.js";
import { OBJLoader } from "three/addons/loaders/OBJLoader.js";
import { PLYLoader } from "three/addons/loaders/PLYLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";
import { useFontSize } from "../../hooks/font-size";
import { useColors } from "../../theme/colors";
import { Text } from "../themed";
import { extensionOf } from "./kind";

type ModelViewerProps = {
    /** Local file:// URI of the downloaded model. */
    uri: string;
    fileName: string;
    /** First frame drawn (filePrev.tsx keeps its loading screen up until then). */
    onReady?: () => void;
    /** The model couldn't be read or drawn. */
    onError: (message: string) => void;
};

// three.js warns "EXT_color_buffer_float extension not supported" when a
// model has float data textures (skinned or morphing models). That extension
// is only for drawing INTO float textures, which this viewer never does, so
// the warning means nothing here. Every other message goes through as usual.
const IGNORED_THREE_MESSAGES = ["EXT_color_buffer_float extension not supported"];
THREE.setConsoleFunction((type, message, ...params) => {
    if (IGNORED_THREE_MESSAGES.some((m) => message.includes(m))) return;
    console[type](message, ...params);
});

/** Starting view: a little from the right and above. */
const START = { yaw: Math.PI / 6, pitch: Math.PI / 9, distance: 3.6 };
const MIN_DISTANCE = 0.6;
const MAX_DISTANCE = 12;
/** Radians per point dragged. */
const ROTATE_SPEED = 0.008;

const TEXTURE_KEYS = [
    "map", "normalMap", "bumpMap", "specularMap", "emissiveMap", "aoMap", "alphaMap",
    "roughnessMap", "metalnessMap", "displacementMap", "lightMap", "envMap",
] as const;

// --- Reading the file ---------------------------------------------------------

/** Loaders ask the manager for anything a model refers to (textures): hand back an empty one. */
class NoTextureLoader extends THREE.Loader<THREE.Texture> {
    override load(_url: string, onLoad?: (t: THREE.Texture) => void): THREE.Texture {
        const texture = new THREE.Texture();
        onLoad?.(texture);
        return texture;
    }
}

function quietManager(): THREE.LoadingManager {
    const manager = new THREE.LoadingManager();
    manager.addHandler(/./, new NoTextureLoader(manager));
    return manager;
}

/** Stands in for Blob while parsing: React Native's can't be made from binary data. */
class PlaceholderBlob {}

/**
 * Embedded images are turned into Blobs and "blob:" URLs, neither of which
 * React Native can make from binary data. While parsing, hand out
 * placeholders instead; the texture loader above then returns an empty
 * texture (dropped afterwards), so the model itself loads, without errors.
 */
async function withoutBlobUrls<T>(parse: () => T | Promise<T>): Promise<T> {
    const g = globalThis as unknown as { Blob: unknown };
    const url = globalThis.URL as unknown as { createObjectURL?: unknown; revokeObjectURL?: unknown };
    const blob = g.Blob;
    const create = url.createObjectURL;
    const revoke = url.revokeObjectURL;
    g.Blob = PlaceholderBlob;
    url.createObjectURL = () => "riftview-no-texture";
    url.revokeObjectURL = () => {};
    try {
        return await parse();
    } finally {
        g.Blob = blob;
        url.createObjectURL = create;
        url.revokeObjectURL = revoke;
    }
}

/**
 * glTF / GLB: answers every texture with "none" before the loader tries to
 * decode the image (which can't work here and would log an error per image).
 */
function skipTextures(): GLTFLoaderPlugin {
    return { name: "riftview_skip_textures", loadTexture: () => Promise.resolve(null) } as unknown as GLTFLoaderPlugin;
}

/** A plain mesh for formats that only have geometry (STL, PLY). */
function meshOf(geometry: THREE.BufferGeometry): THREE.Mesh {
    if (!geometry.getAttribute("normal")) geometry.computeVertexNormals();
    const colored = !!geometry.getAttribute("color");
    return new THREE.Mesh(
        geometry,
        new THREE.MeshStandardMaterial({
            color: colored ? 0xffffff : 0xb8bcc8,
            vertexColors: colored,
            roughness: 0.6,
            metalness: 0.05,
            side: THREE.DoubleSide,
        }),
    );
}

async function loadModel(uri: string, fileName: string): Promise<THREE.Object3D> {
    const file = new File(uri);
    const ext = extensionOf(fileName);
    const manager = quietManager();
    switch (ext) {
        case "obj":
            return new OBJLoader(manager).parse(await file.text());
        case "stl":
            return meshOf(new STLLoader(manager).parse(await file.arrayBuffer()));
        case "ply": {
            const geometry = new PLYLoader(manager).parse(await file.arrayBuffer());
            // A PLY without faces is a point cloud.
            if (!geometry.index) {
                const colored = !!geometry.getAttribute("color");
                return new THREE.Points(geometry, new THREE.PointsMaterial({ size: 0.01, vertexColors: colored, color: colored ? 0xffffff : 0x9aa0ae }));
            }
            return meshOf(geometry);
        }
        case "fbx": {
            const data = await file.arrayBuffer();
            return withoutBlobUrls(() => new FBXLoader(manager).parse(data, ""));
        }
        case "glb":
        case "gltf": {
            const data = await file.arrayBuffer();
            const loader = new GLTFLoader(manager);
            // First in line, ahead of the built-in WebP / AVIF / Basis texture plugins.
            (loader as unknown as { pluginCallbacks: unknown[] }).pluginCallbacks.unshift(skipTextures);
            const gltf = await loader.parseAsync(data, "");
            return gltf.scene;
        }
        default:
            throw new Error("This kind of 3D model isn't supported.");
    }
}

/**
 * Makes materials drawable on the phone:
 *  - drops textures that never got an image (see above), so surfaces show
 *    their colour, not black;
 *  - glass-like "transmission" (glTF KHR_materials_transmission) needs a
 *    multisampled render target, which expo-gl doesn't have: such parts are
 *    shown see-through instead.
 */
function prepareMaterials(root: THREE.Object3D) {
    root.traverse((obj) => {
        const materials = (obj as THREE.Mesh).material;
        if (!materials) return;
        for (const material of Array.isArray(materials) ? materials : [materials]) {
            const m = material as unknown as Record<string, THREE.Texture | null | undefined> & THREE.Material;
            for (const key of TEXTURE_KEYS) {
                const texture = m[key];
                if (texture && !texture.image) m[key] = null;
            }
            const physical = material as THREE.MeshPhysicalMaterial;
            if (physical.isMeshPhysicalMaterial && physical.transmission > 0) {
                physical.transmission = 0;
                physical.transmissionMap = null;
                physical.transparent = true;
                physical.opacity = Math.min(physical.opacity, 0.45);
                physical.depthWrite = false;
            }
            material.needsUpdate = true;
        }
    });
}

/** Centres the model on the origin and scales it to about 2 units across. */
function fitToView(root: THREE.Object3D) {
    const box = new THREE.Box3().setFromObject(root);
    if (box.isEmpty()) throw new Error("This model has nothing to show.");
    const size = box.getSize(new THREE.Vector3());
    const longest = Math.max(size.x, size.y, size.z) || 1;
    const scale = 2 / longest;
    const center = box.getCenter(new THREE.Vector3());
    root.position.sub(center.multiplyScalar(scale));
    root.scale.multiplyScalar(scale);
}

function dispose(root: THREE.Object3D) {
    root.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        mesh.geometry?.dispose();
        const materials = mesh.material;
        if (materials) for (const m of Array.isArray(materials) ? materials : [materials]) m.dispose();
    });
}

// --- Viewer -------------------------------------------------------------------

export default function ModelViewer({ uri, fileName, onReady, onError }: ModelViewerProps) {
    const c = useColors();
    const font_size = useFontSize();

    /** Camera position around the model; changed by gestures. */
    const view = useRef({ ...START });
    /** Draws a frame (set once the scene is ready). */
    const draw = useRef<(() => void) | null>(null);
    const cleanup = useRef<(() => void) | null>(null);
    const background = useRef(c.secondaryBackground);

    useEffect(() => () => cleanup.current?.(), []);

    // Theme changed: repaint the background.
    useEffect(() => {
        background.current = c.secondaryBackground;
        draw.current?.();
    }, [c.secondaryBackground]);

    async function onContextCreate(gl: ExpoWebGLRenderingContext) {
        let model: THREE.Object3D;
        try {
            model = await loadModel(uri, fileName);
            prepareMaterials(model);
            fitToView(model);
        } catch (e) {
            onError((e as Error)?.message ? `This model couldn't be shown. (${(e as Error).message})` : "This model couldn't be shown.");
            return;
        }

        const width = gl.drawingBufferWidth;
        const height = gl.drawingBufferHeight;
        // expo-gl logs "pixelStorei() doesn't support this parameter yet!" for
        // two browser-only settings three.js always sets; skip just those.
        const pixelStorei = gl.pixelStorei.bind(gl);
        gl.pixelStorei = (pname: number, param: number | boolean) => {
            if (pname === gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL || pname === gl.UNPACK_COLORSPACE_CONVERSION_WEBGL) return;
            pixelStorei(pname, param as number);
        };

        // three.js expects a <canvas>; expo-gl gives it the GL context directly.
        const canvas = {
            width,
            height,
            style: {},
            clientWidth: width,
            clientHeight: height,
            addEventListener: () => {},
            removeEventListener: () => {},
            getContext: () => gl,
        } as unknown as HTMLCanvasElement;
        const renderer = new THREE.WebGLRenderer({ canvas, context: gl as unknown as WebGL2RenderingContext, antialias: false });
        // Smoothing comes from the GL view's own multisampling (msaaSamples).
        renderer.setPixelRatio(1); // the drawing buffer is already in pixels
        renderer.setSize(width, height, false);
        renderer.outputColorSpace = THREE.SRGBColorSpace;

        const scene = new THREE.Scene();
        scene.add(model);
        scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8f99, 1.4));
        const camera = new THREE.PerspectiveCamera(40, width / height, 0.01, 100);
        const headlight = new THREE.DirectionalLight(0xffffff, 1.6);
        headlight.position.set(0.5, 1, 1);
        camera.add(headlight);
        scene.add(camera);

        draw.current = () => {
            const { yaw, pitch, distance } = view.current;
            camera.position.set(
                distance * Math.cos(pitch) * Math.sin(yaw),
                distance * Math.sin(pitch),
                distance * Math.cos(pitch) * Math.cos(yaw),
            );
            camera.lookAt(0, 0, 0);
            renderer.setClearColor(background.current, 1);
            renderer.render(scene, camera);
            gl.endFrameEXP();
        };
        cleanup.current = () => {
            draw.current = null;
            dispose(model);
            renderer.dispose();
        };

        draw.current();
        onReady?.();
    }

    // --- Gestures (on the JS thread: they move the camera and draw) ----------
    const pan = usePanGesture({
        runOnJS: true,
        maxPointers: 1,
        onUpdate: (e) => {
            const v = view.current;
            v.yaw -= e.changeX * ROTATE_SPEED;
            v.pitch = Math.min(Math.max(v.pitch + e.changeY * ROTATE_SPEED, -1.5), 1.5);
            draw.current?.();
        },
    });
    const pinch = usePinchGesture({
        runOnJS: true,
        onUpdate: (e) => {
            const v = view.current;
            if (e.scaleChange > 0) v.distance = Math.min(Math.max(v.distance / e.scaleChange, MIN_DISTANCE), MAX_DISTANCE);
            draw.current?.();
        },
    });
    const doubleTap = useTapGesture({
        runOnJS: true,
        numberOfTaps: 2,
        onActivate: () => {
            view.current = { ...START };
            draw.current?.();
        },
    });
    const gestures = useSimultaneousGestures(pan, pinch, doubleTap);

    return (
        <View style={[styles.fill, { backgroundColor: c.secondaryBackground }]}>
            <GestureDetector gesture={gestures}>
                <View style={styles.fill} collapsable={false}>
                    <GLView style={styles.fill} onContextCreate={onContextCreate} msaaSamples={4} />
                </View>
            </GestureDetector>
            <Text style={[styles.hint, { fontSize: font_size - 3, color: c.textSecondary }]} pointerEvents="none">
                Drag to rotate · Pinch to zoom · Double-tap to reset
            </Text>
        </View>
    );
}

const styles = StyleSheet.create({
    fill: {
        flex: 1,
    },
    hint: {
        position: "absolute",
        bottom: 24,
        alignSelf: "center",
        textAlign: "center",
    },
});
