//! The live color adjustment on the GPU — App.jsx's GLImage fragment shader
//! (GL_FRAG) ported to WGSL and drawn through an egui-wgpu paint callback.
//! The base image and its guide planes are uploaded once per base; every
//! slider move is then a uniform update and one quad, like the Electron app.

use crate::develop::Base;
use eframe::egui;
use eframe::egui_wgpu::{self, wgpu};
use std::sync::Arc;

const SHADER: &str = r#"
struct Params {
  wb0: vec4<f32>, wb1: vec4<f32>, wb2: vec4<f32>,
  a: vec4<f32>,   // satGain, exposureGain, contrastAmt, highlightGain
  b: vec4<f32>,   // shadowGain, whiteShift, blackShift, pv
  c: vec4<f32>,   // vibrance, textureAmt, clarityAmt, dehazeAmt
  d: vec4<f32>,   // airlight, shoulderKnee, hiStops, shStops
  e: vec4<f32>,   // contrastS, whitesAmt, blacksAmt, useGuide
  uv: vec4<f32>,  // the visible part of the image: u0, v0, u1, v1
  f: vec4<f32>,   // x: the target is sRGB-encoded (write linear)
};
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var tex: texture_2d<f32>;
@group(0) @binding(2) var gtex: texture_2d<f32>;
@group(0) @binding(3) var samp: sampler;

struct VO { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32> };

@vertex fn vs(@builtin(vertex_index) i: u32) -> VO {
  var q = array<vec2<f32>, 6>(vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(-1.0, 1.0), vec2(-1.0, 1.0), vec2(1.0, -1.0), vec2(1.0, 1.0));
  let p = q[i];
  var o: VO;
  o.pos = vec4<f32>(p, 0.0, 1.0);
  let t = vec2<f32>(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
  o.uv = mix(P.uv.xy, P.uv.zw, t);
  return o;
}

const LUMA = vec3<f32>(0.2126, 0.7152, 0.0722);

fn smoothstepClamp(e0: f32, e1: f32, x: f32) -> f32 {
  let t = clamp((x - e0) / (e1 - e0), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}
fn srgbToLinear(c: vec3<f32>) -> vec3<f32> {
  let lo = c / 12.92;
  let hi = pow(max((c + 0.055) / 1.055, vec3<f32>(0.0)), vec3<f32>(2.4));
  return select(lo, hi, c >= vec3<f32>(0.04045));
}
fn linearToSrgb(c: vec3<f32>) -> vec3<f32> {
  let lo = c * 12.92;
  let hi = 1.055 * pow(max(c, vec3<f32>(0.0)), vec3<f32>(1.0 / 2.4)) - 0.055;
  return select(lo, hi, c >= vec3<f32>(0.0031308));
}
fn srgbToLinear1(c: f32) -> f32 { if (c <= 0.04045) { return c / 12.92; } return pow(max((c + 0.055) / 1.055, 0.0), 2.4); }
fn linearToSrgb1(c: f32) -> f32 { if (c <= 0.0031308) { return c * 12.92; } return 1.055 * pow(max(c, 0.0), 1.0 / 2.4) - 0.055; }

fn detailShift(c: vec3<f32>, gd: vec4<f32>, lumIn: f32) -> f32 {
  let lum = clamp(dot(c, LUMA), 0.0, 1.0);
  let mid = 1.0 - (2.0 * lum - 1.0) * (2.0 * lum - 1.0);
  return P.c.y * (lumIn - gd.r) + P.c.z * (lumIn - gd.g) * (0.3 + 0.7 * mid);
}

fn finish(c: vec3<f32>) -> vec4<f32> {
  let o = clamp(c, vec3<f32>(0.0), vec3<f32>(1.0));
  if (P.f.x > 0.5) { return vec4<f32>(srgbToLinear(o), 1.0); }
  return vec4<f32>(o, 1.0);
}

@fragment fn fs(in: VO) -> @location(0) vec4<f32> {
  let texc = textureSample(tex, samp, in.uv).rgb;
  let gd = textureSample(gtex, samp, in.uv);
  let useGuide = P.e.w > 0.5;
  let satGain = P.a.x; let exposureGain = P.a.y; let contrastAmt = P.a.z; let highlightGain = P.a.w;
  let shadowGain = P.b.x; let whiteShift = P.b.y; let blackShift = P.b.z; let pv = P.b.w;
  let vibrance = P.c.x; let textureAmt = P.c.y; let clarityAmt = P.c.z; let dehazeAmt = P.c.w;
  let airlight = P.d.x; let shoulderKnee = P.d.y; let hiStops = P.d.z; let shStops = P.d.w;
  let contrastS = P.e.x; let whitesAmt = P.e.y; let blacksAmt = P.e.z;

  var lin = srgbToLinear(texc);
  let lumIn = linearToSrgb1(dot(lin, LUMA));

  if (useGuide && dehazeAmt != 0.0) {
    let A = airlight;
    let t = max(0.3, 1.0 - 0.9 * srgbToLinear1(gd.a) / A);
    if (dehazeAmt > 0.0) {
      lin += ((lin - A) / t + A - lin) * dehazeAmt;
    } else {
      lin += (A - lin) * (-dehazeAmt * 0.5 * (0.4 + 0.6 * (1.0 - t)));
    }
    lin = max(lin, vec3<f32>(0.0));
  }

  let wb = mat3x3<f32>(P.wb0.xyz, P.wb1.xyz, P.wb2.xyz);
  lin = max(wb * lin, vec3<f32>(0.0));
  lin *= exposureGain;

  if (vibrance != 0.0) {
    let mx = max(lin.r, max(lin.g, lin.b));
    let mn = min(lin.r, min(lin.g, lin.b));
    var sat = 0.0;
    if (mx > 0.0) { sat = (mx - mn) / mx; }
    var skin = 1.0;
    if (lin.r >= lin.g && lin.g >= lin.b) { skin = 0.5; }
    let gain = 1.0 + vibrance * (1.0 - sat) * (1.0 - sat) * skin;
    let grayV = dot(lin, LUMA);
    lin = grayV + (lin - grayV) * gain;
  }

  let grayLin = dot(lin, LUMA);
  lin = grayLin + (lin - grayLin) * satGain;

  if (useGuide && (hiStops != 0.0 || shStops != 0.0)) {
    let base = max(1e-4, srgbToLinear1(gd.b) * exposureGain);
    let lb2 = log2(base);
    let stops = hiStops * smoothstepClamp(-2.5, 0.0, lb2) + shStops * (1.0 - smoothstepClamp(-6.5, -2.0, lb2));
    lin *= exp2(stops);
  }
  if (shoulderKnee < 1.0) {
    let y = dot(lin, LUMA);
    let kn = shoulderKnee;
    if (y > kn) { lin *= (kn + (1.0 - kn) * (1.0 - exp(-(y - kn) / (1.0 - kn)))) / y; }
  }

  var c = linearToSrgb(max(lin, vec3<f32>(0.0)));

  if (pv >= 1.5) {
    if (contrastS != 0.0) {
      c = clamp(c, vec3<f32>(0.0), vec3<f32>(1.0));
      c -= contrastS * sin(6.283185307 * c);
    }
    if (useGuide && (textureAmt != 0.0 || clarityAmt != 0.0)) { c += detailShift(c, gd, lumIn); }
    if (whitesAmt != 0.0 || blacksAmt != 0.0) {
      let lum = dot(c, LUMA);
      c += whitesAmt * smoothstepClamp(0.45, 1.0, lum) + blacksAmt * (1.0 - smoothstepClamp(0.0, 0.55, lum));
    }
    return finish(c);
  }

  c = (c - 0.5) * (1.0 + contrastAmt) + 0.5;

  let lumH = dot(c, LUMA);
  let hd = smoothstepClamp(0.35, 1.0, lumH) * highlightGain;
  c += select(hd * c, hd * (1.0 - c), hd >= 0.0);
  let lumS = dot(c, LUMA);
  let sd = (1.0 - smoothstepClamp(0.0, 0.5, lumS)) * shadowGain;
  c += select(sd * c, sd * (1.0 - c), sd >= 0.0);

  if (useGuide && (textureAmt != 0.0 || clarityAmt != 0.0)) { c += detailShift(c, gd, lumIn); }

  let lo2 = blackShift;
  let hi2 = 1.0 - whiteShift;
  c = (c - lo2) / max(0.05, hi2 - lo2);
  return finish(c);
}
"#;

/// one uploaded image: its texture, guide planes and uniform buffer
struct Slot {
    id: u64,
    ubuf: wgpu::Buffer,
    bind: wgpu::BindGroup,
    used: u64,
}

pub struct Gpu {
    pipeline: wgpu::RenderPipeline,
    layout: wgpu::BindGroupLayout,
    sampler: wgpu::Sampler,
    srgb_target: bool,
    slots: Vec<Slot>,
    frame: u64,
}

/// sets the pipeline up once (from App::new, with the wgpu render state)
pub fn init(rs: &egui_wgpu::RenderState) {
    let device = &rs.device;
    let module = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("develop"), source: wgpu::ShaderSource::Wgsl(SHADER.into()) });
    let tex_entry = |binding: u32| wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::FRAGMENT,
        ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Float { filterable: true }, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false },
        count: None,
    };
    let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some("develop"),
        entries: &[
            wgpu::BindGroupLayoutEntry { binding: 0, visibility: wgpu::ShaderStages::VERTEX_FRAGMENT, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None }, count: None },
            tex_entry(1),
            tex_entry(2),
            wgpu::BindGroupLayoutEntry { binding: 3, visibility: wgpu::ShaderStages::FRAGMENT, ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering), count: None },
        ],
    });
    let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: Some("develop"), bind_group_layouts: &[Some(&layout)], immediate_size: 0 });
    let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some("develop"),
        layout: Some(&pl),
        vertex: wgpu::VertexState { module: &module, entry_point: Some("vs"), buffers: &[], compilation_options: Default::default() },
        fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some("fs"), targets: &[Some(wgpu::ColorTargetState { format: rs.target_format, blend: None, write_mask: wgpu::ColorWrites::ALL })], compilation_options: Default::default() }),
        primitive: wgpu::PrimitiveState::default(),
        depth_stencil: None,
        multisample: wgpu::MultisampleState::default(),
        multiview_mask: None,
        cache: None,
    });
    // LINEAR, clamped, no mipmaps — the WebGL texture setup
    let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
        label: Some("develop"),
        address_mode_u: wgpu::AddressMode::ClampToEdge,
        address_mode_v: wgpu::AddressMode::ClampToEdge,
        mag_filter: wgpu::FilterMode::Linear,
        min_filter: wgpu::FilterMode::Linear,
        ..Default::default()
    });
    rs.renderer.write().callback_resources.insert(Gpu { pipeline, layout, sampler, srgb_target: rs.target_format.is_srgb(), slots: vec![], frame: 0 });
}

fn rgba_of(img: &image::RgbImage) -> Vec<u8> {
    let mut out = Vec::with_capacity(img.width() as usize * img.height() as usize * 4);
    for px in img.as_raw().chunks_exact(3) {
        out.extend_from_slice(&[px[0], px[1], px[2], 255]);
    }
    out
}

fn texture(device: &wgpu::Device, queue: &wgpu::Queue, w: u32, h: u32, data: &[u8]) -> wgpu::Texture {
    let size = wgpu::Extent3d { width: w.max(1), height: h.max(1), depth_or_array_layers: 1 };
    let t = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("develop"),
        size,
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        // the raw sRGB-encoded bytes: the shader does its own transfer math
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
        view_formats: &[],
    });
    queue.write_texture(t.as_image_copy(), data, wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(4 * size.width), rows_per_image: Some(size.height) }, size);
    t
}

/// draws `base` colored by `params` (core::color::gpu_params) into
/// `visible`, the on-screen part of the image whose full extent is `image`
pub struct ColorPass {
    pub base: Arc<Base>,
    pub params: [f32; 32],
    pub uv: [f32; 4],
}

impl egui_wgpu::CallbackTrait for ColorPass {
    fn prepare(&self, device: &wgpu::Device, queue: &wgpu::Queue, _sd: &egui_wgpu::ScreenDescriptor, _enc: &mut wgpu::CommandEncoder, res: &mut egui_wgpu::CallbackResources) -> Vec<wgpu::CommandBuffer> {
        let Some(g) = res.get_mut::<Gpu>() else { return vec![] };
        g.frame += 1;
        let frame = g.frame;
        if !g.slots.iter().any(|s| s.id == self.base.id) {
            // the base's pixels and guide planes, once
            let img = &self.base.img;
            let tex = texture(device, queue, img.width(), img.height(), &rgba_of(img));
            let gd = &self.base.guides;
            let gtex = texture(device, queue, gd.width as u32, gd.height as u32, &gd.data);
            let ubuf = device.create_buffer(&wgpu::BufferDescriptor { label: Some("develop"), size: 40 * 4, usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
            let bind = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("develop"),
                layout: &g.layout,
                entries: &[
                    wgpu::BindGroupEntry { binding: 0, resource: ubuf.as_entire_binding() },
                    wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::TextureView(&tex.create_view(&Default::default())) },
                    wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::TextureView(&gtex.create_view(&Default::default())) },
                    wgpu::BindGroupEntry { binding: 3, resource: wgpu::BindingResource::Sampler(&g.sampler) },
                ],
            });
            g.slots.push(Slot { id: self.base.id, ubuf, bind, used: frame });
            // the display base, the deep-zoom base and the one before: enough
            while g.slots.len() > 3 {
                let oldest = g.slots.iter().enumerate().min_by_key(|(_, s)| s.used).map(|(i, _)| i).unwrap();
                g.slots.remove(oldest);
            }
        }
        let srgb = g.srgb_target;
        let slot = g.slots.iter_mut().find(|s| s.id == self.base.id).unwrap();
        slot.used = frame;
        let mut u = [0f32; 40];
        u[..32].copy_from_slice(&self.params);
        u[32..36].copy_from_slice(&self.uv);
        u[36] = if srgb { 1.0 } else { 0.0 };
        let bytes: Vec<u8> = u.iter().flat_map(|v| v.to_ne_bytes()).collect();
        queue.write_buffer(&slot.ubuf, 0, &bytes);
        vec![]
    }

    fn paint(&self, _info: egui::PaintCallbackInfo, pass: &mut wgpu::RenderPass<'static>, res: &egui_wgpu::CallbackResources) {
        let Some(g) = res.get::<Gpu>() else { return };
        let Some(slot) = g.slots.iter().find(|s| s.id == self.base.id) else { return };
        pass.set_pipeline(&g.pipeline);
        pass.set_bind_group(0, &slot.bind, &[]);
        pass.draw(0..6, 0..1);
    }
}

/// adds the GPU-colored image to `painter`: `image` is where the whole image
/// lies on screen, `clip` the stage
pub fn paint(painter: &egui::Painter, clip: egui::Rect, image: egui::Rect, base: Arc<Base>, params: [f32; 32]) {
    let vis = image.intersect(clip);
    if vis.width() <= 0.5 || vis.height() <= 0.5 {
        return;
    }
    let u = |x: f32| (x - image.left()) / image.width();
    let v = |y: f32| (y - image.top()) / image.height();
    let uv = [u(vis.left()), v(vis.top()), u(vis.right()), v(vis.bottom())];
    painter.add(egui_wgpu::Callback::new_paint_callback(vis, ColorPass { base, params, uv }));
}
