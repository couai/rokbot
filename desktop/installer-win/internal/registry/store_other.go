//go:build !windows

package registry

import "errors"

var errUnsupported = errors.New("registry: Windows registry is only available on GOOS=windows")

type unsupportedStore struct{}

// NewSystemStore returns a stub Store on non-Windows hosts.
func NewSystemStore() Store { return unsupportedStore{} }

func (unsupportedStore) SetString(string, string, string) error { return errUnsupported }
func (unsupportedStore) SetDWORD(string, string, uint32) error  { return errUnsupported }
func (unsupportedStore) DeleteTree(string) error                { return errUnsupported }
