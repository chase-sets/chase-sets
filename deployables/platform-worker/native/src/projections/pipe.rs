//! The host's endpoint on a Windows development machine: a local named pipe
//! that only this user can open or add instances to. The worker names it with a
//! fresh random suffix; the first instance must be this process's own.
use std::{ffi::c_void, io, path::Path, ptr};
use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
use windows_sys::Win32::{
    Foundation::{CloseHandle, ERROR_NO_DATA, HANDLE, LocalFree},
    Security::{
        Authorization::{
            ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
            SDDL_REVISION_1,
        },
        GetTokenInformation, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
        TokenUser,
    },
    System::Threading::{GetCurrentProcess, OpenProcessToken},
};

/// A protected DACL with one entry: full access for this process's user. No
/// inherited entry, no other principal (not even administrators or SYSTEM).
struct OwnerOnly(PSECURITY_DESCRIPTOR);

impl OwnerOnly {
    fn new() -> io::Result<Self> {
        let sid = user_sid()?;
        let sddl: Vec<u16> = format!("D:P(A;;GA;;;{sid})")
            .encode_utf16()
            .chain([0])
            .collect();
        let mut descriptor: PSECURITY_DESCRIPTOR = ptr::null_mut();
        // SAFETY: sddl is NUL-terminated; the descriptor is freed in Drop.
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut descriptor,
                ptr::null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(Self(descriptor))
    }

    /// Creates one pipe instance under this DACL.
    fn create(&self, options: &ServerOptions, name: &str) -> io::Result<NamedPipeServer> {
        let mut attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: self.0,
            bInheritHandle: 0,
        };
        // SAFETY: the attributes and the descriptor they point to outlive the call.
        unsafe {
            options
                .create_with_security_attributes_raw(name, (&raw mut attributes).cast::<c_void>())
        }
    }
}

impl Drop for OwnerOnly {
    fn drop(&mut self) {
        // SAFETY: allocated by ConvertStringSecurityDescriptorToSecurityDescriptorW.
        unsafe { LocalFree(self.0) };
    }
}

/// This process's user SID in its string form.
pub fn user_sid() -> io::Result<String> {
    let mut token: HANDLE = ptr::null_mut();
    // SAFETY: the pseudo handle needs no closing; the token handle is closed below.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let sid = token_user_sid(token);
    // SAFETY: token is the handle OpenProcessToken returned.
    unsafe { CloseHandle(token) };
    sid
}

fn token_user_sid(token: HANDLE) -> io::Result<String> {
    let mut length = 0u32;
    // SAFETY: a null buffer of length 0 only asks for the required length.
    unsafe { GetTokenInformation(token, TokenUser, ptr::null_mut(), 0, &mut length) };
    if length < size_of::<TOKEN_USER>() as u32 {
        return Err(io::Error::last_os_error());
    }
    // u64 words keep the TOKEN_USER at the start of the buffer aligned.
    let mut buffer = vec![0u64; (length as usize).div_ceil(8)];
    // SAFETY: the buffer holds at least length bytes.
    if unsafe {
        GetTokenInformation(
            token,
            TokenUser,
            buffer.as_mut_ptr().cast(),
            length,
            &mut length,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: GetTokenInformation wrote a TOKEN_USER at the start of the buffer.
    let user = unsafe { &*buffer.as_ptr().cast::<TOKEN_USER>() };
    let mut text = ptr::null_mut();
    // SAFETY: the SID points into buffer, which is still alive; text is freed below.
    if unsafe { ConvertSidToStringSidW(user.User.Sid, &mut text) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: text is a NUL-terminated wide string from ConvertSidToStringSidW.
    let sid = unsafe {
        let length = (0..).take_while(|&i| *text.add(i) != 0).count();
        String::from_utf16(std::slice::from_raw_parts(text, length))
    };
    // SAFETY: allocated by ConvertSidToStringSidW.
    unsafe { LocalFree(text.cast()) };
    sid.map_err(|_| io::Error::from(io::ErrorKind::InvalidData))
}

/// A bound pipe: the next instance waiting for a client, and how to create the
/// one after it.
pub struct PipeListener {
    name: String,
    security: OwnerOnly,
    next: NamedPipeServer,
}

impl PipeListener {
    /// Creates the pipe's first instance. It fails if any process already
    /// created a pipe of this name, so the host never serves beside a squatter.
    pub fn bind(path: &Path) -> io::Result<Self> {
        let name = path
            .to_str()
            .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidInput))?
            .to_owned();
        let security = OwnerOnly::new()?;
        let next = security.create(
            ServerOptions::new()
                .first_pipe_instance(true)
                .reject_remote_clients(true),
            &name,
        )?;
        Ok(Self {
            name,
            security,
            next,
        })
    }

    /// Waits for a client, then readies the next instance before handing over
    /// the connected one. A client that left before the connect completed only
    /// costs its instance.
    pub async fn accept(&mut self) -> io::Result<NamedPipeServer> {
        loop {
            let connected = self.next.connect().await;
            let next = self
                .security
                .create(ServerOptions::new().reject_remote_clients(true), &self.name)?;
            let current = std::mem::replace(&mut self.next, next);
            match connected {
                Ok(()) => return Ok(current),
                Err(error) if error.raw_os_error() == Some(ERROR_NO_DATA as i32) => {}
                Err(error) => return Err(error),
            }
        }
    }

    /// The DACL of the instance waiting for the next client, in SDDL.
    #[cfg(test)]
    pub fn dacl(&self) -> io::Result<String> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Security::{
            Authorization::{
                ConvertSecurityDescriptorToStringSecurityDescriptorW, GetSecurityInfo,
                SE_KERNEL_OBJECT,
            },
            DACL_SECURITY_INFORMATION,
        };
        let mut descriptor: PSECURITY_DESCRIPTOR = ptr::null_mut();
        // SAFETY: the handle is this live instance's; the descriptor is freed below.
        let status = unsafe {
            GetSecurityInfo(
                self.next.as_raw_handle(),
                SE_KERNEL_OBJECT,
                DACL_SECURITY_INFORMATION,
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null_mut(),
                &mut descriptor,
            )
        };
        if status != 0 {
            return Err(io::Error::from_raw_os_error(status as i32));
        }
        let mut text = ptr::null_mut();
        // SAFETY: descriptor came from GetSecurityInfo; text is freed below.
        let converted = unsafe {
            ConvertSecurityDescriptorToStringSecurityDescriptorW(
                descriptor,
                SDDL_REVISION_1,
                DACL_SECURITY_INFORMATION,
                &mut text,
                ptr::null_mut(),
            )
        };
        // SAFETY: allocated by GetSecurityInfo.
        unsafe { LocalFree(descriptor) };
        if converted == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: text is a NUL-terminated wide string; allocated by the conversion.
        let sddl = unsafe {
            let length = (0..).take_while(|&i| *text.add(i) != 0).count();
            let sddl = String::from_utf16(std::slice::from_raw_parts(text, length));
            LocalFree(text.cast());
            sddl
        };
        sddl.map_err(|_| io::Error::from(io::ErrorKind::InvalidData))
    }
}
