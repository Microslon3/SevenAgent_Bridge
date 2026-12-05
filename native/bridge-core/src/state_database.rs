use std::{fs, path::Path};

use rusqlite::{Connection, OpenFlags};

pub(crate) fn open_existing(path: &str) -> rusqlite::Result<Connection> {
    let path = Path::new(path);
    if !path.is_absolute() {
        return Err(rusqlite::Error::InvalidPath(path.to_path_buf()));
    }
    for (index, entry) in path.ancestors().enumerate() {
        let metadata = fs::symlink_metadata(entry)
            .map_err(|_| rusqlite::Error::InvalidPath(entry.to_path_buf()))?;
        if (index == 0 && !metadata.is_file()) || (index > 0 && !metadata.is_dir()) {
            return Err(rusqlite::Error::InvalidPath(entry.to_path_buf()));
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
            if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(rusqlite::Error::InvalidPath(entry.to_path_buf()));
            }
        }
    }
    Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
}
