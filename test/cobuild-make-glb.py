"""造一个带 3 张贴图的 .glb（真 Blender 测试用，test/cobuild-import-0922.test.mjs）：三个方块、三张生成的图（2048、512、256），每块一种材质。

用法：blender -b --factory-startup --python cobuild-make-glb.py -- out.glb
"""
import sys

import bpy

out = sys.argv[sys.argv.index("--") + 1]
bpy.ops.wm.read_factory_settings(use_empty=True)
for i, px in enumerate((2048, 512, 256)):
    bpy.ops.mesh.primitive_cube_add(size=2, location=(i * 2.4 - 2.4, 0, 1))
    ob = bpy.context.active_object
    ob.name = "block%d" % i
    img = bpy.data.images.new("tex%d" % i, px, px)
    img.generated_color = (0.2 + 0.25 * i, 0.5, 0.3, 1.0)
    mat = bpy.data.materials.new("mat%d" % i)
    mat.use_nodes = True
    tex = mat.node_tree.nodes.new("ShaderNodeTexImage")
    tex.image = img
    bsdf = mat.node_tree.nodes["Principled BSDF"]
    mat.node_tree.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
    ob.data.materials.append(mat)
bpy.ops.export_scene.gltf(filepath=out, export_format="GLB")
print('{"make_glb": 1, "ok": true}')
