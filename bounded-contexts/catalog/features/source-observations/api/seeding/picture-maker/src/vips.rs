//! What sharp 0.35.5 asks of libvips for the pictures this program makes, in its order (`pipeline.cc` and
//! `common.cc`), so that the same library gives the same bytes. The library is the one sharp
//! ships with, and is opened when this process starts.
//!
//! Every call into it is `unsafe` for one reason: its C functions take what `Api` declares.
//! An image is only ever used while `Api` and the bytes it was read from are there, which the
//! lifetime of `Image` keeps, and each is released once.
#![allow(unsafe_code, reason = "a C library")]
use libloading::os::unix::{Library, RTLD_LOCAL, RTLD_NOW};
use std::{
    ffi::{CStr, c_char, c_double, c_int, c_void},
    marker::PhantomData,
    ptr::{null, null_mut},
};

/// What ends the options of a call.
const END: *const c_char = null();

// `VipsBandFormat`
const UCHAR: c_int = 0;
const USHORT: c_int = 2;
// `VipsInterpretation`
const B_W: c_int = 1;
const CMYK: c_int = 15;
const LABS: c_int = 21;
const SRGB: c_int = 22;
const RGB16: c_int = 25;
const GREY16: c_int = 26;
/// `VIPS_KERNEL_LANCZOS3`
const LANCZOS3: c_int = 5;
/// `VIPS_ACCESS_SEQUENTIAL`
const SEQUENTIAL: c_int = 1;
/// `VIPS_FAIL_ON_WARNING`
const ON_WARNING: c_int = 3;
// `VipsForeignSubsample`
const SUBSAMPLED: c_int = 1;
const WHOLE: c_int = 2;
/// `VIPS_FOREIGN_PNG_FILTER_NONE`
const UNFILTERED: c_int = 8;
/// `VIPS_INTENT_PERCEPTUAL`
const PERCEPTUAL: c_int = 0;
const NO: c_int = 0;
const YES: c_int = 1;
/// `VipsAngle`
const QUARTER: c_int = 1;
const HALF: c_int = 2;
const THREE_QUARTERS: c_int = 3;
/// `VIPS_DIRECTION_HORIZONTAL`
const ACROSS: c_int = 0;

/// `limitInputPixels` and `limitInputChannels`, as sharp has them.
pub const MOST_PIXELS: i64 = 0x3FFF * 0x3FFF;
const MOST_BANDS: i32 = 5;
/// What sharp says of a picture with more pixels than that.
pub const TOO_LARGE: &str = "Input image exceeds pixel limit";
/// The longest side of a WebP picture.
const LONGEST: i32 = 16_383;
/// `TRIM_THRESHOLD`
const TRIMMED: f64 = 8.0;

type Object = *mut c_void;

macro_rules! api {
    ($($name:ident: fn($($of:tt)*) $(-> $gives:ty)?;)*) => {
        pub struct Api {
            $($name: unsafe extern "C" fn($($of)*) $(-> $gives)?,)*
            most_pixels: i64,
            _library: Library,
        }

        impl Api {
            fn bind(library: Library) -> Result<Self, String> {
                Ok(Self {
                    $($name: {
                        let name = concat!(stringify!($name), "\0").as_bytes();
                        // SAFETY: the C declaration of this function is the type of its field.
                        *unsafe { library.get(name) }.map_err(|error| error.to_string())?
                    },)*
                    most_pixels: MOST_PIXELS,
                    _library: library,
                })
            }
        }
    };
}

api! {
    vips_init: fn(*const c_char) -> c_int;
    vips_concurrency_set: fn(c_int);
    vips_cache_set_max: fn(c_int);
    vips_error_buffer: fn() -> *const c_char;
    vips_error_clear: fn();
    vips_foreign_find_load_buffer: fn(*const c_void, usize) -> *const c_char;
    vips_image_new_from_buffer: fn(*const c_void, usize, *const c_char, ...) -> Object;
    vips_image_new_from_memory: fn(*const c_void, usize, c_int, c_int, c_int, c_int) -> Object;
    vips_jpegload_buffer: fn(*const c_void, usize, *mut Object, ...) -> c_int;
    vips_webpload_buffer: fn(*const c_void, usize, *mut Object, ...) -> c_int;
    vips_svgload_buffer: fn(*const c_void, usize, *mut Object, ...) -> c_int;
    vips_image_get_typeof: fn(Object, *const c_char) -> usize;
    vips_blob_get_type: fn() -> usize;
    vips_image_get_int: fn(Object, *const c_char, *mut c_int) -> c_int;
    vips_image_set_int: fn(Object, *const c_char, c_int);
    vips_image_remove: fn(Object, *const c_char) -> c_int;
    vips_image_get_width: fn(Object) -> c_int;
    vips_image_get_height: fn(Object) -> c_int;
    vips_image_get_bands: fn(Object) -> c_int;
    vips_image_get_format: fn(Object) -> c_int;
    vips_image_get_interpretation: fn(Object) -> c_int;
    vips_image_get_page_height: fn(Object) -> c_int;
    vips_image_hasalpha: fn(Object) -> c_int;
    vips_image_is_sequential: fn(Object) -> c_int;
    vips_image_copy_memory: fn(Object) -> Object;
    vips_interpretation_max_alpha: fn(c_int) -> c_double;
    vips_copy: fn(Object, *mut Object, ...) -> c_int;
    vips_cast: fn(Object, *mut Object, c_int, ...) -> c_int;
    vips_premultiply: fn(Object, *mut Object, ...) -> c_int;
    vips_unpremultiply: fn(Object, *mut Object, ...) -> c_int;
    vips_flatten: fn(Object, *mut Object, ...) -> c_int;
    vips_resize: fn(Object, *mut Object, c_double, ...) -> c_int;
    vips_colourspace: fn(Object, *mut Object, c_int, ...) -> c_int;
    vips_icc_transform: fn(Object, *mut Object, *const c_char, ...) -> c_int;
    vips_bandjoin_const: fn(Object, *mut Object, *const c_double, c_int, ...) -> c_int;
    vips_extract_band: fn(Object, *mut Object, c_int, ...) -> c_int;
    vips_extract_area: fn(Object, *mut Object, c_int, c_int, c_int, c_int, ...) -> c_int;
    vips_rot: fn(Object, *mut Object, c_int, ...) -> c_int;
    vips_flip: fn(Object, *mut Object, c_int, ...) -> c_int;
    vips_getpoint: fn(Object, *mut *mut c_double, *mut c_int, c_int, c_int, ...) -> c_int;
    vips_find_trim: fn(Object, *mut c_int, *mut c_int, *mut c_int, *mut c_int, ...) -> c_int;
    vips_array_double_new: fn(*const c_double, c_int) -> *mut c_void;
    vips_area_unref: fn(*mut c_void);
    vips_webpsave_buffer: fn(Object, *mut *mut c_void, *mut usize, ...) -> c_int;
    vips_jpegsave_buffer: fn(Object, *mut *mut c_void, *mut usize, ...) -> c_int;
    vips_pngsave_buffer: fn(Object, *mut *mut c_void, *mut usize, ...) -> c_int;
    vips_image_write_to_memory: fn(Object, *mut usize) -> *mut c_void;
    g_object_unref: fn(*mut c_void);
    g_free: fn(*mut c_void);
}

/// Decoded, eight bits to a band.
#[derive(Debug, Clone)]
pub struct Pixels {
    pub bytes: Vec<u8>,
    pub width: i32,
    pub height: i32,
    pub bands: i32,
}

#[derive(Clone, Copy)]
pub enum Input<'a> {
    Encoded(&'a [u8]),
    Raw(&'a Pixels),
}

#[derive(Clone, Copy)]
pub enum Output {
    Raw,
    Webp {
        quality: i32,
        effort: i32,
        lossless: bool,
    },
    Jpeg {
        quality: i32,
        /// Keeps the colors of every pixel, which takes more room.
        whole: bool,
    },
    Png,
}

/// One pipeline of sharp.
#[derive(Default, Clone, Copy)]
pub struct Asked {
    /// Turns the picture as its camera says it was held.
    pub upright: bool,
    /// Cuts a ground away, or without one the ground of the first pixel.
    pub trim: Option<Option<[f64; 4]>>,
    /// Puts it on a ground of this color where it lets something through. For eight bits to a band.
    pub flatten: Option<[f64; 3]>,
    pub ensure_alpha: bool,
    /// Ends in the colors of the sRGB profile, also where it was worked on in wider ones.
    pub profiled: bool,
    /// No wider and no higher than this, and never made larger.
    pub width: Option<i32>,
    pub height: Option<i32>,
}

struct Image<'a> {
    api: &'a Api,
    at: Object,
    /// The bytes it is read from.
    of: PhantomData<&'a [u8]>,
}

impl Drop for Image<'_> {
    fn drop(&mut self) {
        unsafe { (self.api.g_object_unref)(self.at) }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Jpeg,
    Png,
    Webp,
    Svg,
    Tiff,
    Heif,
    Gif,
    Other,
    Raw,
}

impl Kind {
    fn of(loader: &str) -> Self {
        let names = [
            ("Jpeg", Self::Jpeg),
            ("Uhdr", Self::Jpeg),
            ("Png", Self::Png),
            ("Webp", Self::Webp),
            ("Svg", Self::Svg),
            ("Tiff", Self::Tiff),
            ("Heif", Self::Heif),
            ("gif", Self::Gif),
            ("Gif", Self::Gif),
        ];
        let found = names.into_iter().find(|(name, _)| loader.contains(name));
        found.map_or(Self::Other, |(_, kind)| kind)
    }
}

/// How often a picture is larger than what is asked for, across and down.
type Shrink = (f64, f64);
/// The most a picture may be across and down.
type Bounds = (Option<i32>, Option<i32>);

fn count(of: usize) -> c_int {
    c_int::try_from(of).unwrap_or(c_int::MAX)
}

impl Api {
    /// The library at this path, with one thread and without a cache.
    pub fn open(path: &str) -> Result<Self, String> {
        // SAFETY: what the library does as it is loaded is its own.
        let library = unsafe { Library::open(Some(path), RTLD_NOW | RTLD_LOCAL) };
        let api = Self::bind(library.map_err(|error| error.to_string())?)?;
        if unsafe { (api.vips_init)(c"picture-maker".as_ptr()) } != 0 {
            return Err(api.error());
        }
        unsafe {
            (api.vips_concurrency_set)(1);
            (api.vips_cache_set_max)(0);
        }
        Ok(api)
    }

    /// The same library, for pictures of no more pixels than these.
    pub fn of_at_most(self, most_pixels: i64) -> Self {
        Self {
            most_pixels,
            ..self
        }
    }

    fn error(&self) -> String {
        let words = unsafe { CStr::from_ptr((self.vips_error_buffer)()) };
        let words = words.to_string_lossy().into_owned();
        unsafe { (self.vips_error_clear)() };
        words
    }

    fn image(&self, at: Object, code: c_int) -> Result<Image<'_>, String> {
        if code != 0 || at.is_null() {
            return Err(self.error());
        }
        Ok(Image {
            api: self,
            at,
            of: PhantomData,
        })
    }

    /// `metadata`: how wide and high an encoded picture is.
    pub fn size(&self, body: &[u8]) -> Result<(i32, i32), String> {
        let (image, _) = self.input(Input::Encoded(body))?;
        Ok((image.width(), image.height()))
    }

    /// The same, and what its bytes are.
    pub fn header(&self, body: &[u8]) -> Result<(Kind, i32, i32), String> {
        let (image, kind) = self.input(Input::Encoded(body))?;
        Ok((kind, image.width(), image.height()))
    }

    pub fn run(&self, input: Input<'_>, asked: &Asked, output: Output) -> Result<Pixels, String> {
        let made = self.piped(input, asked, output);
        unsafe { (self.vips_error_clear)() };
        made.map_err(|words| words.trim().to_owned())
    }

    /// `OpenInput`
    fn input<'a>(&'a self, input: Input<'a>) -> Result<(Image<'a>, Kind), String> {
        let (image, kind) = match input {
            Input::Raw(Pixels {
                bytes,
                width,
                height,
                bands,
            }) => {
                let at = unsafe {
                    let (at, len) = (bytes.as_ptr().cast(), bytes.len());
                    (self.vips_image_new_from_memory)(at, len, *width, *height, *bands, UCHAR)
                };
                let image = self.image(at, 0)?;
                let space = if *bands < 3 { B_W } else { SRGB };
                let image = image.then(|of, out| unsafe {
                    (self.vips_copy)(of, out, c"interpretation".as_ptr(), space, END)
                })?;
                (image, Kind::Raw)
            }
            Input::Encoded(body) => {
                let loader = unsafe {
                    (self.vips_foreign_find_load_buffer)(body.as_ptr().cast(), body.len())
                };
                if loader.is_null() {
                    self.error();
                    return Err("Input buffer contains unsupported image format".into());
                }
                let kind = Kind::of(&unsafe { CStr::from_ptr(loader) }.to_string_lossy());
                let image = self.load(body, kind, 0);
                let corrupt = |words| format!("Input buffer has corrupt header: {words}");
                (image.map_err(corrupt)?, kind)
            }
        };
        if i64::from(image.width()) * i64::from(image.height()) > self.most_pixels {
            return Err(TOO_LARGE.into());
        }
        if image.bands() > MOST_BANDS {
            return Err("Input image exceeds channel limit".into());
        }
        Ok((image, kind))
    }

    fn load<'a>(&'a self, body: &'a [u8], kind: Kind, page: c_int) -> Result<Image<'a>, String> {
        let (at, len) = (body.as_ptr().cast(), body.len());
        let load = self.vips_image_new_from_buffer;
        let access = c"access".as_ptr();
        let fail_on = c"fail-on".as_ptr();
        let (n, page_of) = (c"n".as_ptr(), c"page".as_ptr());
        let none = c"".as_ptr();
        let image = unsafe {
            match kind {
                Kind::Webp | Kind::Gif | Kind::Heif => load(
                    at, len, none, access, SEQUENTIAL, fail_on, ON_WARNING, n, YES, page_of, page,
                    END,
                ),
                Kind::Tiff => load(
                    at,
                    len,
                    none,
                    access,
                    SEQUENTIAL,
                    fail_on,
                    ON_WARNING,
                    n,
                    YES,
                    page_of,
                    page,
                    c"subifd".as_ptr(),
                    -1 as c_int,
                    END,
                ),
                Kind::Svg => load(
                    at,
                    len,
                    none,
                    access,
                    SEQUENTIAL,
                    fail_on,
                    ON_WARNING,
                    c"dpi".as_ptr(),
                    72.0_f64,
                    END,
                ),
                _ => load(at, len, none, access, SEQUENTIAL, fail_on, ON_WARNING, END),
            }
        };
        let image = self.image(image, 0)?;
        // A file of several pictures says which one it is of.
        if kind == Kind::Heif
            && page == 0
            && image.int(c"n-pages").is_some_and(|pages| pages > 1)
            && let Some(primary @ 1..) = image.int(c"heif-primary")
        {
            return self.load(body, kind, primary);
        }
        Ok(image)
    }

    /// The picture again, made smaller while it is decoded, where its format can be.
    fn smaller<'a>(
        &'a self,
        body: &'a [u8],
        kind: Kind,
        (across, down): Shrink,
    ) -> Result<Option<Image<'a>>, String> {
        let (at, len) = (body.as_ptr().cast(), body.len());
        let (access, fail_on) = (c"access".as_ptr(), c"fail-on".as_ptr());
        let by = across.min(down);
        let mut out = null_mut();
        let code = match kind {
            Kind::Jpeg => {
                let steps = [8, 4, 2].into_iter();
                let mut step: c_int = steps.fold(1, |found, step| {
                    if found == 1 && by >= f64::from(step) {
                        step
                    } else {
                        found
                    }
                });
                // Something is left for the better way of making it smaller.
                if step > 1 && by.floor() == f64::from(step) {
                    step /= 2;
                }
                if step == 1 {
                    return Ok(None);
                }
                unsafe {
                    (self.vips_jpegload_buffer)(
                        at,
                        len,
                        &raw mut out,
                        access,
                        SEQUENTIAL,
                        fail_on,
                        ON_WARNING,
                        c"shrink".as_ptr(),
                        step,
                        END,
                    )
                }
            }
            Kind::Webp if by > 1.0 => unsafe {
                (self.vips_webpload_buffer)(
                    at,
                    len,
                    &raw mut out,
                    access,
                    SEQUENTIAL,
                    fail_on,
                    ON_WARNING,
                    c"n".as_ptr(),
                    YES,
                    c"page".as_ptr(),
                    NO,
                    c"scale".as_ptr(),
                    1.0 / by,
                    END,
                )
            },
            Kind::Svg if by != 1.0 => unsafe {
                (self.vips_svgload_buffer)(
                    at,
                    len,
                    &raw mut out,
                    access,
                    SEQUENTIAL,
                    fail_on,
                    ON_WARNING,
                    c"dpi".as_ptr(),
                    72.0_f64,
                    c"scale".as_ptr(),
                    1.0 / by,
                    END,
                )
            },
            _ => return Ok(None),
        };
        self.image(out, code).map(Some)
    }

    fn piped(&self, input: Input<'_>, asked: &Asked, output: Output) -> Result<Pixels, String> {
        let (mut image, kind) = self.input(input)?;
        // sharp trims and shrinks the picture as it lies, and turns it after that.
        let (angle, mirrored) = if asked.upright {
            image.held()
        } else {
            (NO, false)
        };
        let bounds = match angle {
            QUARTER | THREE_QUARTERS => (asked.height, asked.width),
            _ => (asked.width, asked.height),
        };
        if let Some(ground) = &asked.trim {
            image = image.again_readable()?.trimmed(ground.as_ref())?;
        }
        let mut height = image.height();
        if let (true, None, Input::Encoded(body)) = (bounds != (None, None), &asked.trim, input) {
            let shrink = image.shrink(height, bounds);
            if let Some(smaller) = self.smaller(body, kind, shrink)? {
                image = smaller;
            }
            height = unsafe { (self.vips_image_get_page_height)(image.at) };
        }
        if image.has(c"gainmap") || image.has(c"gainmap-data") {
            image = image.copy()?;
            unsafe {
                (self.vips_image_remove)(image.at, c"gainmap".as_ptr());
                (self.vips_image_remove)(image.at, c"gainmap-data".as_ptr());
            }
        }
        let shrink = image.shrink(height, bounds);
        let worked_in = image.working_space();
        image = image.in_working_space()?;
        if let Some(ground) = asked.flatten
            && image.has_alpha()
        {
            image = image.flattened(&ground)?;
        }
        image = image.resized(shrink)?;
        image = image.turned(angle, mirrored)?;
        if asked.ensure_alpha && !image.has_alpha() {
            let most = unsafe { (self.vips_interpretation_max_alpha)(image.space()) };
            image = image.then(|of, out| unsafe {
                (self.vips_bandjoin_const)(of, out, &raw const most, 1, END)
            })?;
        }
        let space = image.space();
        if [RGB16, GREY16].contains(&space) {
            image = image.cast(USHORT)?;
        }
        if space != SRGB {
            let from = c"source_space".as_ptr();
            image = image.then(|of, out| unsafe {
                (self.vips_colourspace)(of, out, SRGB, from, space, END)
            })?;
        }
        if asked.profiled {
            image = image.in_profile_of(worked_in);
        }
        image = image.copy()?;
        unsafe { (self.vips_image_set_int)(image.at, c"loop".as_ptr(), 1) };
        image.written(output)
    }
}

impl<'a> Image<'a> {
    fn then(&self, step: impl FnOnce(Object, *mut Object) -> c_int) -> Result<Self, String> {
        let mut out = null_mut();
        let code = step(self.at, &raw mut out);
        self.api.image(out, code)
    }

    fn copy(&self) -> Result<Self, String> {
        self.then(|of, out| unsafe { (self.api.vips_copy)(of, out, END) })
    }

    fn cast(&self, format: c_int) -> Result<Self, String> {
        self.then(|of, out| unsafe { (self.api.vips_cast)(of, out, format, END) })
    }

    fn width(&self) -> i32 {
        unsafe { (self.api.vips_image_get_width)(self.at) }
    }

    fn height(&self) -> i32 {
        unsafe { (self.api.vips_image_get_height)(self.at) }
    }

    fn bands(&self) -> i32 {
        unsafe { (self.api.vips_image_get_bands)(self.at) }
    }

    fn format(&self) -> c_int {
        unsafe { (self.api.vips_image_get_format)(self.at) }
    }

    fn space(&self) -> c_int {
        unsafe { (self.api.vips_image_get_interpretation)(self.at) }
    }

    fn has_alpha(&self) -> bool {
        unsafe { (self.api.vips_image_hasalpha)(self.at) != 0 }
    }

    /// Whether something of this name comes with the picture, as its bytes.
    fn has(&self, name: &CStr) -> bool {
        let found = unsafe { (self.api.vips_image_get_typeof)(self.at, name.as_ptr()) };
        found == unsafe { (self.api.vips_blob_get_type)() }
    }

    fn int(&self, name: &CStr) -> Option<c_int> {
        if unsafe { (self.api.vips_image_get_typeof)(self.at, name.as_ptr()) } == 0 {
            return None;
        }
        let mut value = 0;
        let code = unsafe { (self.api.vips_image_get_int)(self.at, name.as_ptr(), &raw mut value) };
        (code == 0).then_some(value)
    }

    /// `StaySequential`: decoded whole, where it could be read from its beginning only.
    fn again_readable(self) -> Result<Self, String> {
        if unsafe { (self.api.vips_image_is_sequential)(self.at) } == 0 {
            return Ok(self);
        }
        let whole = unsafe { (self.api.vips_image_copy_memory)(self.at) };
        let copy = self.api.image(whole, 0)?.copy()?;
        unsafe { (self.api.vips_image_remove)(copy.at, c"vips-sequential".as_ptr()) };
        Ok(copy)
    }

    /// `CalculateExifRotationAndFlop`: how far the picture has to be turned, and whether it is
    /// mirrored after that.
    fn held(&self) -> (c_int, bool) {
        match self.int(c"orientation") {
            Some(2) => (NO, true),
            Some(3) => (HALF, false),
            Some(4) => (HALF, true),
            Some(5) => (QUARTER, true),
            Some(6) => (QUARTER, false),
            Some(7) => (THREE_QUARTERS, true),
            Some(8) => (THREE_QUARTERS, false),
            _ => (NO, false),
        }
    }

    fn turned(self, angle: c_int, mirrored: bool) -> Result<Self, String> {
        let mut image = self;
        if angle != NO {
            let turn = image.api.vips_rot;
            image = image
                .again_readable()?
                .then(|of, out| unsafe { turn(of, out, angle, END) })?;
        }
        if mirrored {
            let mirror = image.api.vips_flip;
            image = image.then(|of, out| unsafe { mirror(of, out, ACROSS, END) })?;
        }
        Ok(image)
    }

    /// `ResolveShrink` of a picture that keeps its proportions.
    fn shrink(&self, height: i32, (widest, highest): Bounds) -> Shrink {
        let (across, down) = (f64::from(self.width()), f64::from(height));
        let over = |side: f64, most: Option<i32>| most.map_or(1.0, |most| side / f64::from(most));
        let by = over(across, widest).max(over(down, highest)).max(1.0);
        (by.min(across), by.min(down))
    }

    /// The profile a picture is worked on in, which for sixteen bits to a band is a wider one.
    fn working_space(&self) -> &'static CStr {
        if self.space() == RGB16 {
            c"p3"
        } else {
            c"srgb"
        }
    }

    /// From the profile it was worked on in to sRGB. One that cannot be used is as none.
    fn in_profile_of(self, worked_in: &CStr) -> Self {
        let transform = self.api.vips_icc_transform;
        let made = self.then(|of, out| unsafe {
            transform(
                of,
                out,
                c"srgb".as_ptr(),
                c"input_profile".as_ptr(),
                worked_in.as_ptr(),
                c"embedded".as_ptr(),
                YES,
                c"depth".as_ptr(),
                8 as c_int,
                c"intent".as_ptr(),
                PERCEPTUAL,
                END,
            )
        });
        made.unwrap_or(self)
    }

    /// The colors its own profile gives it, or those of ink in the colors of a screen.
    fn in_working_space(self) -> Result<Self, String> {
        let space = self.space();
        let is_deep = space == RGB16;
        let to = self.working_space().as_ptr();
        let intent = c"intent".as_ptr();
        let transform = self.api.vips_icc_transform;
        if self.has(c"icc-profile-data") && ![LABS, GREY16].contains(&space) {
            let depth: c_int = if is_deep { 16 } else { 8 };
            let (embedded, depth_of) = (c"embedded".as_ptr(), c"depth".as_ptr());
            let own = self.then(|of, out| unsafe {
                transform(
                    of, out, to, embedded, YES, depth_of, depth, intent, PERCEPTUAL, END,
                )
            });
            // A profile that cannot be used is as none.
            return Ok(own.unwrap_or(self));
        }
        if space == CMYK {
            let (from, ink) = (c"input_profile".as_ptr(), c"cmyk".as_ptr());
            return self.then(|of, out| unsafe {
                transform(of, out, to, from, ink, intent, PERCEPTUAL, END)
            });
        }
        Ok(self)
    }

    fn resized(self, (across, down): Shrink) -> Result<Self, String> {
        #[expect(clippy::float_cmp, reason = "as sharp compares them")]
        if across == 1.0 && down == 1.0 {
            return Ok(self);
        }
        let (vscale, kernel) = (c"vscale".as_ptr(), c"kernel".as_ptr());
        let resize = |image: &Self| {
            image.then(|of, out| unsafe {
                let resize = self.api.vips_resize;
                resize(
                    of,
                    out,
                    1.0 / across,
                    vscale,
                    1.0 / down,
                    kernel,
                    LANCZOS3,
                    END,
                )
            })
        };
        if !self.has_alpha() {
            return resize(&self);
        }
        let format = self.format();
        let image = self.then(|of, out| unsafe { (self.api.vips_premultiply)(of, out, END) })?;
        let image = resize(&image.cast(format)?)?;
        let image = image.then(|of, out| unsafe { (self.api.vips_unpremultiply)(of, out, END) })?;
        image.cast(format)
    }

    /// Where a picture is other than this ground: its left, top, width and height.
    fn other_than(&self, ground: &[f64], threshold: f64) -> Result<[c_int; 4], String> {
        let [mut left, mut top, mut width, mut height] = [0; 4];
        let code = unsafe {
            let of = (self.api.vips_array_double_new)(ground.as_ptr(), count(ground.len()));
            let code = (self.api.vips_find_trim)(
                self.at,
                &raw mut left,
                &raw mut top,
                &raw mut width,
                &raw mut height,
                c"background".as_ptr(),
                of,
                c"line_art".as_ptr(),
                NO,
                c"threshold".as_ptr(),
                threshold,
                END,
            );
            (self.api.vips_area_unref)(of);
            code
        };
        if code != 0 {
            return Err(self.api.error());
        }
        Ok([left, top, width, height])
    }

    fn flattened(&self, ground: &[f64]) -> Result<Self, String> {
        self.then(|image, out| unsafe {
            let of = (self.api.vips_array_double_new)(ground.as_ptr(), count(ground.len()));
            let code = (self.api.vips_flatten)(image, out, c"background".as_ptr(), of, END);
            (self.api.vips_area_unref)(of);
            code
        })
    }

    fn first_pixel(&self) -> Result<Vec<f64>, String> {
        let corner = self.cut([0, 0, 1, 1])?;
        let (mut at, mut len) = (null_mut(), 0);
        let code =
            unsafe { (self.api.vips_getpoint)(corner.at, &raw mut at, &raw mut len, 0, 0, END) };
        if code != 0 {
            return Err(self.api.error());
        }
        // SAFETY: it gave this many values, which are freed once they are copied.
        unsafe {
            let values = std::slice::from_raw_parts(at, usize::try_from(len).unwrap_or(0)).to_vec();
            (self.api.g_free)(at.cast());
            Ok(values)
        }
    }

    fn cut(&self, [left, top, width, height]: [c_int; 4]) -> Result<Self, String> {
        self.then(|of, out| unsafe {
            (self.api.vips_extract_area)(of, out, left, top, width, height, END)
        })
    }

    /// `Trim`
    fn trimmed(self, ground: Option<&[f64; 4]>) -> Result<Self, String> {
        if self.width() < 3 && self.height() < 3 {
            return Err("Image to trim must be at least 3x3 pixels".into());
        }
        let mut threshold = TRIMMED;
        let mut ground = match ground {
            None => self.first_pixel()?,
            Some(ground) if [RGB16, GREY16].contains(&self.space()) => {
                threshold *= 256.0;
                ground.map(|value| value * 256.0).to_vec()
            }
            Some(ground) => ground.to_vec(),
        };
        let clear = [ground.last().copied().unwrap_or_default()];
        if self.has_alpha() {
            ground.pop();
        } else {
            ground.resize(usize::try_from(self.bands()).unwrap_or_default(), 0.0);
        }
        let found = self.other_than(&ground, threshold)?;
        let [left, top, width, height] = found;
        let is_found = width > 0 && height > 0;
        if self.has_alpha() {
            let last = self.bands() - 1;
            let alpha = self
                .then(|of, out| unsafe { (self.api.vips_extract_band)(of, out, last, END) })?
                .other_than(&clear, threshold)?;
            let [left_of, top_of, width_of, height_of] = alpha;
            if width_of > 0 && height_of > 0 {
                if !is_found {
                    return self.cut(alpha);
                }
                let (from, below) = (left.min(left_of), top.min(top_of));
                let to = (left + width).max(left_of + width_of);
                let end = (top + height).max(top_of + height_of);
                return self.cut([from, below, to - from, end - below]);
            }
        }
        if is_found { self.cut(found) } else { Ok(self) }
    }

    fn written(self, output: Output) -> Result<Pixels, String> {
        let (width, height, bands) = (self.width(), self.height(), self.bands());
        let mut len = 0;
        let data = match output {
            Output::Raw => {
                let image = match self.format() {
                    UCHAR => self,
                    _ => self.cast(UCHAR)?,
                };
                let api = image.api;
                let data = unsafe { (api.vips_image_write_to_memory)(image.at, &raw mut len) };
                if data.is_null() {
                    return Err(api.error());
                }
                Made { api, data }
            }
            Output::Webp {
                quality,
                effort,
                lossless,
            } => {
                if width > LONGEST || self.int(c"page-height").unwrap_or(height) > LONGEST {
                    return Err("Processed image is too large for the WebP format".into());
                }
                let mut data = null_mut();
                let code = unsafe {
                    (self.api.vips_webpsave_buffer)(
                        self.at,
                        &raw mut data,
                        &raw mut len,
                        c"keep".as_ptr(),
                        NO,
                        c"Q".as_ptr(),
                        quality,
                        c"lossless".as_ptr(),
                        c_int::from(lossless),
                        c"near_lossless".as_ptr(),
                        NO,
                        c"smart_subsample".as_ptr(),
                        NO,
                        c"smart_deblock".as_ptr(),
                        NO,
                        c"preset".as_ptr(),
                        NO,
                        c"effort".as_ptr(),
                        effort,
                        c"min_size".as_ptr(),
                        NO,
                        c"mixed".as_ptr(),
                        NO,
                        c"exact".as_ptr(),
                        NO,
                        c"alpha_q".as_ptr(),
                        100 as c_int,
                        END,
                    )
                };
                if code != 0 {
                    return Err(self.api.error());
                }
                Made {
                    api: self.api,
                    data,
                }
            }
            Output::Jpeg { quality, whole } => {
                let mut data = null_mut();
                let code = unsafe {
                    (self.api.vips_jpegsave_buffer)(
                        self.at,
                        &raw mut data,
                        &raw mut len,
                        c"keep".as_ptr(),
                        NO,
                        c"Q".as_ptr(),
                        quality,
                        c"interlace".as_ptr(),
                        NO,
                        c"subsample_mode".as_ptr(),
                        if whole { WHOLE } else { SUBSAMPLED },
                        c"trellis_quant".as_ptr(),
                        NO,
                        c"quant_table".as_ptr(),
                        0 as c_int,
                        c"overshoot_deringing".as_ptr(),
                        NO,
                        c"optimize_scans".as_ptr(),
                        NO,
                        c"optimize_coding".as_ptr(),
                        YES,
                        END,
                    )
                };
                if code != 0 {
                    return Err(self.api.error());
                }
                Made {
                    api: self.api,
                    data,
                }
            }
            Output::Png => {
                let mut data = null_mut();
                let code = unsafe {
                    (self.api.vips_pngsave_buffer)(
                        self.at,
                        &raw mut data,
                        &raw mut len,
                        c"keep".as_ptr(),
                        NO,
                        c"interlace".as_ptr(),
                        NO,
                        c"compression".as_ptr(),
                        9 as c_int,
                        c"filter".as_ptr(),
                        UNFILTERED,
                        c"palette".as_ptr(),
                        NO,
                        c"Q".as_ptr(),
                        100 as c_int,
                        c"effort".as_ptr(),
                        7 as c_int,
                        c"bitdepth".as_ptr(),
                        8 as c_int,
                        c"dither".as_ptr(),
                        1.0_f64,
                        END,
                    )
                };
                if code != 0 {
                    return Err(self.api.error());
                }
                Made {
                    api: self.api,
                    data,
                }
            }
        };
        // SAFETY: it gave this many bytes, which are freed once they are copied.
        let bytes = unsafe { std::slice::from_raw_parts(data.data.cast::<u8>(), len) }.to_vec();
        Ok(Pixels {
            bytes,
            width,
            height,
            bands,
        })
    }
}

/// Bytes the library made.
struct Made<'a> {
    api: &'a Api,
    data: *mut c_void,
}

impl Drop for Made<'_> {
    fn drop(&mut self) {
        unsafe { (self.api.g_free)(self.data) }
    }
}
