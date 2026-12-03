//! Narrow Win32 boundary for querying the kernel's accounting on a borrowed job handle.

#![cfg(windows)]
#![deny(unsafe_op_in_unsafe_fn)]

use std::io;
use std::os::windows::io::{AsRawHandle, BorrowedHandle};
use windows_sys::Win32::System::JobObjects::{
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JobObjectBasicAccountingInformation,
    QueryInformationJobObject,
};

/// Reads `ActiveProcesses` without changing the job or taking ownership of its handle.
pub fn active_process_count(job: BorrowedHandle<'_>) -> io::Result<u32> {
    let mut information = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
    let size = size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32;
    let mut returned_size = 0;
    // SAFETY: the handle is borrowed for this call and both output buffers are
    // writable locals. The selected information class matches the type and size.
    let success = unsafe {
        QueryInformationJobObject(
            job.as_raw_handle(),
            JobObjectBasicAccountingInformation,
            (&mut information as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
            size,
            &mut returned_size,
        )
    };
    if success == 0 {
        return Err(io::Error::last_os_error());
    }
    if returned_size != size {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "incomplete job accounting",
        ));
    }
    Ok(information.ActiveProcesses)
}
