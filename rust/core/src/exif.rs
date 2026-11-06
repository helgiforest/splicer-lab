//! The EXIF fields the Info panel shows (the Electron read-exif handler's
//! set, via exifr there).

#[derive(Clone, Debug, Default)]
pub struct Exif {
    pub make: Option<String>,
    pub model: Option<String>,
    pub lens: Option<String>,
    pub iso: Option<u32>,
    pub exposure: Option<f64>,
    pub fnumber: Option<f64>,
    pub focal: Option<f64>,
    pub focal35: Option<f64>,
    pub taken: Option<String>,
}

pub fn read(path: &std::path::Path) -> Option<Exif> {
    let file = std::fs::File::open(path).ok()?;
    let mut r = std::io::BufReader::new(file);
    let ex = exif::Reader::new().read_from_container(&mut r).ok()?;
    use exif::{In, Tag, Value};
    let s = |t: Tag| ex.get_field(t, In::PRIMARY).map(|f| f.display_value().to_string().trim_matches('"').trim().to_string()).filter(|v| !v.is_empty());
    let num = |t: Tag| {
        ex.get_field(t, In::PRIMARY).and_then(|f| match &f.value {
            Value::Rational(v) => v.first().map(|r| r.to_f64()),
            Value::SRational(v) => v.first().map(|r| r.to_f64()),
            Value::Short(v) => v.first().map(|x| *x as f64),
            Value::Long(v) => v.first().map(|x| *x as f64),
            _ => None,
        })
    };
    let round2 = |v: f64| (v * 100.0).round() / 100.0;
    Some(Exif {
        make: s(Tag::Make),
        model: s(Tag::Model),
        lens: s(Tag::LensModel),
        iso: num(Tag::PhotographicSensitivity).map(|v| v as u32),
        exposure: num(Tag::ExposureTime),
        fnumber: num(Tag::FNumber).map(round2),
        focal: num(Tag::FocalLength),
        focal35: num(Tag::FocalLengthIn35mmFilm),
        taken: s(Tag::DateTimeOriginal).map(|d| {
            // "2024-05-01 12:34:56" → "01.05.2024"
            let p: Vec<&str> = d.split([' ', '-', ':']).collect();
            if p.len() >= 3 { format!("{}.{}.{}", p[2], p[1], p[0]) } else { d }
        }),
    })
}

/// the fields an export keeps with "Keep EXIF" (Make, Model, LensModel,
/// DateTimeOriginal — the Electron exifMetaFor set)
pub fn read_raw(path: &std::path::Path) -> Option<Vec<exif::Field>> {
    let file = std::fs::File::open(path).ok()?;
    let mut r = std::io::BufReader::new(file);
    let ex = exif::Reader::new().read_from_container(&mut r).ok()?;
    use exif::{In, Tag};
    let fields: Vec<exif::Field> = [Tag::Make, Tag::Model, Tag::LensModel, Tag::DateTimeOriginal].iter().filter_map(|t| ex.get_field(*t, In::PRIMARY).cloned()).collect();
    (!fields.is_empty()).then_some(fields)
}
