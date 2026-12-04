//go:build windows

package main

import (
	"fmt"
	"runtime"
	"syscall"
	"unsafe"
)

var shGetPropertyStoreFromParsingName = shell32.NewProc("SHGetPropertyStoreFromParsingName")

type guid struct {
	data1 uint32
	data2 uint16
	data3 uint16
	data4 [8]byte
}

type propertyKey struct {
	fmtid guid
	pid   uint32
}

// propVariant matches the 24-byte x64 PROPVARIANT union layout for VT_LPWSTR.
type propVariant struct {
	vt   uint16
	res1 uint16
	res2 uint16
	res3 uint16
	val  uintptr
	pad  uintptr
}

var (
	// IID_IPropertyStore {886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99}
	iidIPropertyStore = guid{0x886D8EEB, 0x8CF2, 0x4446, [8]byte{0x8D, 0x02, 0xCD, 0xBA, 0x1D, 0xBD, 0xCF, 0x99}}
	// PKEY_AppUserModel_ID {9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3}, pid 5
	pkeyAppUserModelID = propertyKey{
		fmtid: guid{0x9F4C2855, 0x9F79, 0x4B39, [8]byte{0xA8, 0xD0, 0xE1, 0xD4, 0x2D, 0xE1, 0xD5, 0xF3}},
		pid:   5,
	}
)

// stampShortcutAppUserModelID stamps System.AppUserModel.ID onto an existing .lnk
// file so Windows 10/11 associates desktop notifications with the application ID.
func stampShortcutAppUserModelID(shortcutPath, aumid string) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	const (
		coinitApartmentThreaded = 0x2
		rpcEChangedMode         = 0x80010106
		gpsReadWrite            = 0x2
		vtLpwstr                = 31
	)
	hr, _, _ := coInitializeEx.Call(0, coinitApartmentThreaded)
	if hr == 0 || hr == 1 {
		defer coUninitialize.Call()
	} else if uint32(hr) != rpcEChangedMode {
		return fmt.Errorf("CoInitializeEx failed: 0x%08x", uint32(hr))
	}

	pathPtr, err := syscall.UTF16PtrFromString(shortcutPath)
	if err != nil {
		return err
	}
	aumidPtr, err := syscall.UTF16PtrFromString(aumid)
	if err != nil {
		return err
	}

	type propertyStore struct {
		vtbl *[8]uintptr
	}
	var store *propertyStore
	hr, _, _ = shGetPropertyStoreFromParsingName.Call(
		uintptr(unsafe.Pointer(pathPtr)),
		0,
		gpsReadWrite,
		uintptr(unsafe.Pointer(&iidIPropertyStore)),
		uintptr(unsafe.Pointer(&store)),
	)
	runtime.KeepAlive(pathPtr)
	if int32(hr) < 0 || store == nil {
		return fmt.Errorf("SHGetPropertyStoreFromParsingName failed: 0x%08x", uint32(hr))
	}

	storePtr := uintptr(unsafe.Pointer(store))
	defer syscall.SyscallN(store.vtbl[2], storePtr) // IUnknown::Release

	pv := propVariant{vt: vtLpwstr, val: uintptr(unsafe.Pointer(aumidPtr))}
	hr, _, _ = syscall.SyscallN(store.vtbl[6], storePtr, uintptr(unsafe.Pointer(&pkeyAppUserModelID)), uintptr(unsafe.Pointer(&pv))) // IPropertyStore::SetValue
	runtime.KeepAlive(aumidPtr)
	runtime.KeepAlive(&pv)
	if int32(hr) < 0 {
		return fmt.Errorf("IPropertyStore::SetValue failed: 0x%08x", uint32(hr))
	}

	hr, _, _ = syscall.SyscallN(store.vtbl[7], storePtr) // IPropertyStore::Commit
	if int32(hr) < 0 {
		return fmt.Errorf("IPropertyStore::Commit failed: 0x%08x", uint32(hr))
	}
	return nil
}
