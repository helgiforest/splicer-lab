//! Background image loading: a few worker threads decode thumbnails and
//! proxies (generating the cache file first if needed) while the UI keeps
//! drawing. Newest request first — what just scrolled into view wins over
//! what scrolled past.

use splicer_core::cache::{self, Kind};
use std::collections::{HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::{mpsc, Arc, Condvar, Mutex};

pub struct Job {
    pub key: String,
    pub kind: Kind,
    pub src: PathBuf,
    /// downscale the result to this long edge (0 = keep)
    pub max_long: u32,
    /// apply these edits (stored in the original's frame of `orig` w×h)
    pub edits: Option<(splicer_core::render::Edits, f64, f64)>,
}

pub struct Loaded {
    pub key: String,
    pub image: Result<eframe::egui::ColorImage, String>,
}

struct Queue {
    jobs: VecDeque<Job>,
    queued: HashSet<String>,
}

pub struct Loader {
    queue: Arc<(Mutex<Queue>, Condvar)>,
    rx: mpsc::Receiver<Loaded>,
}

impl Loader {
    pub fn new(threads: usize, ctx: eframe::egui::Context) -> Loader {
        let queue = Arc::new((Mutex::new(Queue { jobs: VecDeque::new(), queued: HashSet::new() }), Condvar::new()));
        let (tx, rx) = mpsc::channel();
        for _ in 0..threads {
            let queue = queue.clone();
            let tx = tx.clone();
            let ctx = ctx.clone();
            std::thread::spawn(move || loop {
                let job = {
                    let (lock, cv) = &*queue;
                    let mut q = lock.lock().unwrap();
                    loop {
                        if let Some(j) = q.jobs.pop_back() {
                            q.queued.remove(&j.key);
                            break j;
                        }
                        q = cv.wait(q).unwrap();
                    }
                };
                let image = load(&job);
                if tx.send(Loaded { key: job.key, image }).is_err() {
                    return;
                }
                ctx.request_repaint();
            });
        }
        Loader { queue, rx }
    }

    /// queue a job unless the same key is already waiting
    pub fn request(&self, job: Job) {
        let (lock, cv) = &*self.queue;
        let mut q = lock.lock().unwrap();
        if q.queued.insert(job.key.clone()) {
            q.jobs.push_back(job);
            // don't let a long scroll pile up thousands of stale requests
            while q.jobs.len() > 400 {
                if let Some(old) = q.jobs.pop_front() {
                    q.queued.remove(&old.key);
                }
            }
            cv.notify_one();
        }
    }

    pub fn is_queued(&self, key: &str) -> bool {
        self.queue.0.lock().unwrap().queued.contains(key)
    }

    pub fn poll(&self) -> Vec<Loaded> {
        self.rx.try_iter().collect()
    }
}

fn load(job: &Job) -> Result<eframe::egui::ColorImage, String> {
    let file = cache::ensure(job.kind, &job.src)?;
    let mut img = image::open(&file).map_err(|e| e.to_string())?;
    if let Some((e, ow, oh)) = &job.edits {
        let max = (job.max_long > 0).then_some(job.max_long);
        img = image::DynamicImage::ImageRgb8(splicer_core::render::render(&img.to_rgb8(), *ow, *oh, Some(e), max));
    } else if job.max_long > 0 && img.width().max(img.height()) > job.max_long {
        img = img.thumbnail(job.max_long, job.max_long);
    }
    let rgba = img.to_rgba8();
    let size = [rgba.width() as usize, rgba.height() as usize];
    Ok(eframe::egui::ColorImage::from_rgba_unmultiplied(size, rgba.as_raw()))
}
