package qm;

import java.io.IOException;

public interface w {
    interface a {
        D r();
        F a(D req) throws IOException;
    }

    F intercept(a chain) throws IOException;
}
