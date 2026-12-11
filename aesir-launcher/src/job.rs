//! Windows Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
//!
//! Adapted from the proven in-repo pattern in
//! `packages/cli-rs/crates/util/src/win.rs` (`KillOnCloseJob`): closing the
//! last handle of the job terminates every process assigned to it, so a
//! launcher killed via Task Manager never orphans the bundled server (or a
//! grandchild the server spawned).
//!
//! Off Windows this is a no-op stub with the same API, so `cargo check` and
//! `cargo test` run cleanly on Linux (the strict-failure handling in
//! `server::spawn_server` is shared code and applies on both).
//!
//! Strictness contract (PROC-03): creating the job or assigning the child
//! either succeeds completely or the caller refuses to start the server
//! at all — there is no tolerated "run without a job" path.

#[cfg(windows)]
pub struct KillOnCloseJob(std::os::windows::io::OwnedHandle);

#[cfg(windows)]
impl KillOnCloseJob {
    pub fn new() -> std::io::Result<Self> {
        use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
            SetInformationJobObject,
        };
        // SAFETY: an anonymous job (null name / null security attributes); the
        // returned handle is owned by the `OwnedHandle` below.
        let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if job.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        // SAFETY: `CreateJobObjectW` returned a handle this function owns.
        let job = unsafe { OwnedHandle::from_raw_handle(job) };
        // SAFETY: all-zero is a valid value of this plain info struct.
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: the struct and its size match the information class;
        // `job` is open and owned above.
        let set = unsafe {
            SetInformationJobObject(
                job.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                std::ptr::from_ref(&limits).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if set == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(KillOnCloseJob(job))
    }

    /// Assigns `child` to this job. Failure is fatal to the caller: some
    /// sandboxes forbid nesting a job inside an existing job, and a job
    /// the child is *not* in protects nothing — the child and its
    /// grandchildren would be orphaned if the launcher dies. Callers must
    /// kill/reap the child and abort startup on error (see
    /// `server::spawn_server`, PROC-03), never log-and-continue.
    pub fn assign(&self, child: &std::process::Child) -> std::io::Result<()> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        // SAFETY: both handles are open: the job is owned by `self`, the
        // process handle is owned by `child`.
        if unsafe { AssignProcessToJobObject(self.0.as_raw_handle(), child.as_raw_handle()) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
}

/// Non-Windows stub: same API, never owns a kernel object.
#[cfg(not(windows))]
pub struct KillOnCloseJob;

#[cfg(not(windows))]
impl KillOnCloseJob {
    pub fn new() -> std::io::Result<Self> {
        Ok(KillOnCloseJob)
    }

    #[allow(dead_code)]
    pub fn assign(&self, _child: &std::process::Child) -> std::io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The job type is always constructible through the same API on every
    /// platform; on the non-Windows stub assignment trivially succeeds.
    /// (Real assignment failure cannot be forced portably in a unit test —
    /// the fatal handling of that error lives in `server::spawn_server`
    /// and is covered by `job_setup_error` tests there.)
    #[test]
    fn job_constructs_and_assigns_on_current_platform() {
        let job = KillOnCloseJob::new().expect("job creation succeeds");
        #[cfg(not(windows))]
        {
            let mut child = std::process::Command::new("true")
                .spawn()
                .expect("stub child spawns");
            job.assign(&child).expect("stub assignment succeeds");
            let _ = child.wait();
        }
        #[cfg(windows)]
        {
            // Compile-only on the Windows check target: a real job is
            // created above; assignment is exercised against the real
            // server child during spawn.
            let _ = &job;
        }
    }
}
