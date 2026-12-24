//go:build windows

package registry

import (
	"encoding/binary"
	"syscall"
	"unsafe"
)

var (
	advapi32            = syscall.NewLazyDLL("advapi32.dll")
	procRegCreateKeyExW = advapi32.NewProc("RegCreateKeyExW")
	procRegSetValueExW  = advapi32.NewProc("RegSetValueExW")
	procRegDeleteTreeW  = advapi32.NewProc("RegDeleteTreeW")
)

const (
	errFileNotFound = syscall.Errno(2)
	errPathNotFound = syscall.Errno(3)
)

// SystemStore writes directly to HKEY_CURRENT_USER via advapi32.dll.
type SystemStore struct{}

// NewSystemStore returns a Store backed by the Windows HKCU registry hive.
func NewSystemStore() Store { return SystemStore{} }

func createHKCUKey(subkey string) (syscall.Handle, error) {
	p, err := syscall.UTF16PtrFromString(subkey)
	if err != nil {
		return 0, err
	}
	var h syscall.Handle
	r0, _, _ := procRegCreateKeyExW.Call(
		uintptr(syscall.HKEY_CURRENT_USER),
		uintptr(unsafe.Pointer(p)),
		0,
		0,
		0,
		syscall.KEY_SET_VALUE|syscall.KEY_CREATE_SUB_KEY,
		0,
		uintptr(unsafe.Pointer(&h)),
		0,
	)
	if r0 != 0 {
		return 0, syscall.Errno(r0)
	}
	return h, nil
}

func (SystemStore) SetString(subkey, name, value string) error {
	h, err := createHKCUKey(subkey)
	if err != nil {
		return err
	}
	defer syscall.RegCloseKey(h)

	var namePtr *uint16
	if name != "" {
		namePtr, err = syscall.UTF16PtrFromString(name)
		if err != nil {
			return err
		}
	}
	utf16Val, err := syscall.UTF16FromString(value)
	if err != nil {
		return err
	}
	r0, _, _ := procRegSetValueExW.Call(
		uintptr(h),
		uintptr(unsafe.Pointer(namePtr)),
		0,
		syscall.REG_SZ,
		uintptr(unsafe.Pointer(&utf16Val[0])),
		uintptr(len(utf16Val)*2),
	)
	if r0 != 0 {
		return syscall.Errno(r0)
	}
	return nil
}

func (SystemStore) SetDWORD(subkey, name string, value uint32) error {
	h, err := createHKCUKey(subkey)
	if err != nil {
		return err
	}
	defer syscall.RegCloseKey(h)

	namePtr, err := syscall.UTF16PtrFromString(name)
	if err != nil {
		return err
	}
	var buf [4]byte
	binary.LittleEndian.PutUint32(buf[:], value)
	r0, _, _ := procRegSetValueExW.Call(
		uintptr(h),
		uintptr(unsafe.Pointer(namePtr)),
		0,
		syscall.REG_DWORD,
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(len(buf)),
	)
	if r0 != 0 {
		return syscall.Errno(r0)
	}
	return nil
}

func (SystemStore) DeleteTree(subkey string) error {
	p, err := syscall.UTF16PtrFromString(subkey)
	if err != nil {
		return err
	}
	r0, _, _ := procRegDeleteTreeW.Call(
		uintptr(syscall.HKEY_CURRENT_USER),
		uintptr(unsafe.Pointer(p)),
	)
	if r0 == 0 {
		return nil
	}
	errno := syscall.Errno(r0)
	if errno == errFileNotFound || errno == errPathNotFound {
		return ErrNotExist
	}
	return errno
}
